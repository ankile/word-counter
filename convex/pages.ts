import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requireOwnedBook, requireOwnedPage, requireUserId } from "./auth";
import { refreshBookComparison } from "./compare";
import { deletePageLemmas } from "./lemmas";
import { openSlots } from "./sampling";
import { resolveOrdinary, shortPageBelow } from "./stats";
import type { BoundingBox } from "./validators";

/** All pages of a book, ordered by page number. */
export async function pagesForBook(ctx: QueryCtx, bookId: Id<"books">) {
  return await ctx.db
    .query("pages")
    .withIndex("by_book_and_page_number", (q) => q.eq("bookId", bookId))
    .collect();
}

export function avgWordsPerPage(processedCount: number, totalWordCount: number): number | null {
  return processedCount > 0 ? Math.round(totalWordCount / processedCount) : null;
}

export function summarizePages(pages: Pick<Doc<"pages">, "status" | "wordCount">[]) {
  const processed = pages.filter((p) => p.status === "done");
  const totalWordCount = processed.reduce((sum, p) => sum + p.wordCount!, 0);
  return {
    pageCount: pages.length,
    processedCount: processed.length,
    totalWordCount,
    avgWordsPerPage: avgWordsPerPage(processed.length, totalWordCount),
  };
}

/** Recompute and store a book's cached page counts from its pages. */
export async function syncBookPageSummary(ctx: MutationCtx, bookId: Id<"books">) {
  const book = await ctx.db.get("books", bookId);
  if (!book) return;
  const { pageCount, processedCount, totalWordCount } = summarizePages(await pagesForBook(ctx, bookId));
  if (
    book.pageCount !== pageCount ||
    book.processedCount !== processedCount ||
    book.totalWordCount !== totalWordCount
  ) {
    await ctx.db.patch("books", bookId, { pageCount, processedCount, totalWordCount });
  }
}

export async function upsertPageBoundingBoxes(
  ctx: MutationCtx,
  bookId: Id<"books">,
  pageId: Id<"pages">,
  boxes: BoundingBox[] | undefined
) {
  const existing = await ctx.db
    .query("pageBoundingBoxes")
    .withIndex("by_page", (q) => q.eq("pageId", pageId))
    .unique();
  if (boxes && boxes.length > 0) {
    if (existing) {
      await ctx.db.patch("pageBoundingBoxes", existing._id, { boxes });
    } else {
      await ctx.db.insert("pageBoundingBoxes", { bookId, pageId, boxes });
    }
  } else if (existing) {
    await ctx.db.delete("pageBoundingBoxes", existing._id);
  }
}

export async function deletePageBoundingBoxes(ctx: MutationCtx, pageId: Id<"pages">) {
  const existing = await ctx.db
    .query("pageBoundingBoxes")
    .withIndex("by_page", (q) => q.eq("pageId", pageId))
    .unique();
  if (existing) await ctx.db.delete("pageBoundingBoxes", existing._id);
}

/** Header lines a page of this book may carry (title on one side, author on the other). */
export function runningHeaders(book: Doc<"books">): string[] {
  return [book.title, ...(book.author?.split(", ") ?? [])];
}

export async function queueOcr(ctx: MutationCtx, book: Doc<"books">, page: Pick<Doc<"pages">, "_id" | "imageStorageId">) {
  await ctx.scheduler.runAfter(0, internal.ocrAction.processPage, {
    pageId: page._id,
    imageStorageId: page.imageStorageId,
    runningHeaders: runningHeaders(book),
    bookLanguage: book.language ?? "",
  });
}

export async function deletePage(ctx: MutationCtx, page: Doc<"pages">) {
  await deletePageBoundingBoxes(ctx, page._id);
  await deletePageLemmas(ctx, page._id);
  await ctx.storage.delete(page.imageStorageId);
  await ctx.db.delete("pages", page._id);
}

export const listByBook = query({
  args: { bookId: v.id("books") },
  handler: async (ctx, args) => {
    await requireOwnedBook(ctx, args.bookId);
    const pages = await pagesForBook(ctx, args.bookId);
    // How the estimate classifies each counted page; a page not counted yet is ordinary unless the reader said not
    const counted = pages.filter((p) => p.status === "done");
    const resolved = new Map(
      resolveOrdinary(counted.map((p) => ({ ...p, wordCount: p.wordCount! }))).map((p) => [p._id, p])
    );
    const shortBelow = shortPageBelow(counted.map((p) => p.wordCount!));
    return await Promise.all(
      pages.map(async (page) => ({
        ...page,
        imageUrl: await ctx.storage.getUrl(page.imageStorageId),
        countsAsOrdinary: resolved.get(page._id)?.ordinary ?? page.ordinary ?? true,
        shortBelow,
      }))
    );
  },
});

export const getBoundingBoxes = query({
  args: { pageId: v.id("pages") },
  handler: async (ctx, args) => {
    await requireOwnedPage(ctx, args.pageId);
    const row = await ctx.db
      .query("pageBoundingBoxes")
      .withIndex("by_page", (q) => q.eq("pageId", args.pageId))
      .unique();
    return row?.boxes ?? [];
  },
});

export const generateUploadUrl = mutation({
  args: {},
  handler: async (ctx) => {
    await requireUserId(ctx);
    return await ctx.storage.generateUploadUrl();
  },
});

/**
 * Create pages for uploaded images (numbered after the book's last page) and queue OCR. With `slots`, image i
 * fills the open random slot slots[i]; otherwise the pages are hand-chosen.
 */
export const createMany = mutation({
  args: {
    bookId: v.id("books"),
    imageStorageIds: v.array(v.id("_storage")),
    slots: v.optional(v.array(v.number())),
  },
  handler: async (ctx, args) => {
    const book = await requireOwnedBook(ctx, args.bookId);
    const pages = await pagesForBook(ctx, args.bookId);
    if (args.slots) {
      const open = new Set(openSlots(book.randomSlots ?? [], pages));
      if (args.slots.length !== args.imageStorageIds.length || args.slots.some((slot) => !open.delete(slot))) {
        throw new Error("Not an open random page");
      }
    }
    const firstPageNumber = (pages.at(-1)?.pageNumber ?? 0) + 1;

    for (const [i, imageStorageId] of args.imageStorageIds.entries()) {
      const pageId = await ctx.db.insert("pages", {
        bookId: args.bookId,
        imageStorageId,
        pageNumber: firstPageNumber + i,
        origin: args.slots ? "random" : "chosen",
        bookPage: args.slots?.[i],
        ordinary: null,
        status: "pending",
        hasBoundingBoxes: false,
        createdAt: Date.now(),
      });
      await queueOcr(ctx, book, { _id: pageId, imageStorageId });
    }
    await syncBookPageSummary(ctx, args.bookId);
  },
});

export const reprocess = mutation({
  args: { id: v.id("pages") },
  handler: async (ctx, args) => {
    const page = await requireOwnedPage(ctx, args.id);
    const book = await requireOwnedBook(ctx, page.bookId);
    await ctx.db.patch("pages", args.id, { status: "pending" });
    await syncBookPageSummary(ctx, page.bookId);
    await refreshBookComparison(ctx, page.bookId);
    await queueOcr(ctx, book, page);
  },
});

/** Mark whether a page is an ordinary page of running text, or (null) leave it to the word-count rule. */
export const setOrdinary = mutation({
  args: { id: v.id("pages"), ordinary: v.union(v.boolean(), v.null()) },
  handler: async (ctx, args) => {
    const page = await requireOwnedPage(ctx, args.id);
    await ctx.db.patch("pages", args.id, { ordinary: args.ordinary });
    await refreshBookComparison(ctx, page.bookId);
  },
});

/** Record (or clear) the printed page number of a hand-chosen page. A random page's number is its slot. */
export function validateBookPage(bookPage: number | undefined, totalPages: number | undefined) {
  if (bookPage !== undefined && (!Number.isInteger(bookPage) || bookPage < 1 || (totalPages !== undefined && bookPage > totalPages))) {
    throw new Error(`Printed page must be a whole number from 1${totalPages === undefined ? "" : ` to ${totalPages}`}`);
  }
}

export const setBookPage = mutation({
  args: { id: v.id("pages"), bookPage: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const page = await requireOwnedPage(ctx, args.id);
    if (page.origin === "random") throw new Error("A random page's number is fixed by its slot");
    const book = await requireOwnedBook(ctx, page.bookId);
    validateBookPage(args.bookPage, book.totalPages);
    await ctx.db.patch("pages", args.id, { bookPage: args.bookPage });
  },
});

export const remove = mutation({
  args: { id: v.id("pages") },
  handler: async (ctx, args) => {
    const page = await requireOwnedPage(ctx, args.id);
    await deletePage(ctx, page);
    await syncBookPageSummary(ctx, page.bookId);
    await refreshBookComparison(ctx, page.bookId);
  },
});
