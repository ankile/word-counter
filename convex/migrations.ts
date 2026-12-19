/**
 * Data migrations, run by hand: npx convex run [--prod] migrations:<name>
 */

import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation } from "./_generated/server";
import { refreshBookComparison } from "./compare";
import { LEMMATIZER_VERSION } from "./lemmaCore";
import { pageLemmasForBook, queueBookLemmas } from "./lemmas";
import { pagesForBook, queueOcr, summarizePages, syncBookPageSummary } from "./pages";
import { COUNTING_VERSION } from "./textAnalysis";
import { MIN_VOCABULARY_PAGES } from "./vocabulary";

/**
 * Fields a page from before random sampling gets: every one of them was picked by hand, and is left to the automatic
 * ordinary-page rule until the owner marks it. Pages already counted were counted under version 1 of the counting
 * rule.
 */
export function backfilledPageFields(page: Doc<"pages">): Partial<Doc<"pages">> {
  return {
    ...(page.origin === undefined && { origin: "chosen" as const }),
    ...(page.ordinary === undefined && { ordinary: null }),
    ...(page.status === "done" && page.countingVersion === undefined && { countingVersion: 1 }),
  };
}

/** Give pages created before origin/ordinary existed their values. Idempotent. */
export const backfillPageSampling = internalMutation({
  args: {},
  handler: async (ctx) => {
    let patched = 0;
    for (const page of await ctx.db.query("pages").collect()) {
      const fields = backfilledPageFields(page);
      if (Object.keys(fields).length > 0) {
        await ctx.db.patch("pages", page._id, fields);
        patched++;
      }
    }
    return patched;
  },
});

/**
 * Before automatic classification every page was created ticked as ordinary, so a stored true is the old default, not
 * a reader's choice: it becomes null (automatic). A false was the reader unticking a page and stays.
 */
export function automaticOrdinaryFields(page: Doc<"pages">): Partial<Doc<"pages">> {
  return page.ordinary === true ? { ordinary: null } : {};
}

/** Hand pages still carrying the old default to the automatic rule. Idempotent. */
export const automaticOrdinary = internalMutation({
  args: {},
  handler: async (ctx) => {
    let patched = 0;
    for (const page of await ctx.db.query("pages").collect()) {
      const fields = automaticOrdinaryFields(page);
      if (Object.keys(fields).length > 0) {
        await ctx.db.patch("pages", page._id, fields);
        patched++;
      }
    }
    return patched;
  },
});

/** Re-run OCR on every page counted under an older COUNTING_VERSION (after the counting rule changes). */
export const reprocessStalePages = internalMutation({
  args: {},
  handler: async (ctx) => {
    let queued = 0;
    const affectedBooks = new Set<Id<"books">>();
    for (const page of await ctx.db.query("pages").collect()) {
      if (page.status === "done" && page.countingVersion !== COUNTING_VERSION) {
        await ctx.db.patch("pages", page._id, { status: "pending" });
        await queueOcr(ctx, (await ctx.db.get("books", page.bookId))!, page);
        affectedBooks.add(page.bookId);
        queued++;
      }
    }
    for (const bookId of affectedBooks) {
      await syncBookPageSummary(ctx, bookId);
      await refreshBookComparison(ctx, bookId);
    }
    return queued;
  },
});

/** Re-run lemmatization on every book whose lemmas are missing or from an older LEMMATIZER_VERSION. */
export const relemmatizeStaleBooks = internalMutation({
  args: {},
  handler: async (ctx) => {
    const books = await ctx.db.query("books").collect();
    let queued = 0;
    for (const book of books) {
      if (book.processedCount < MIN_VOCABULARY_PAGES) continue;
      const done = (await pagesForBook(ctx, book._id)).filter(
        (p) => p.status === "done" && (p.extractedText?.trim().length ?? 0) > 0
      );
      if (done.length < MIN_VOCABULARY_PAGES) continue;
      const existing = await pageLemmasForBook(ctx, book._id);
      const stale =
        book.lemmatizerVersion !== LEMMATIZER_VERSION ||
        book.lemmaStatus !== "done" ||
        done.some((p) => !existing.has(p._id));
      if (stale) {
        await queueBookLemmas(ctx, book._id, true);
        queued++;
      }
    }
    return queued;
  },
});

/** Re-run OCR on all pages of a single book (e.g. after OCR cleanup improvements). */
export const reprocessBookPages = internalMutation({
  args: { bookId: v.id("books") },
  handler: async (ctx, args) => {
    const book = await ctx.db.get("books", args.bookId);
    if (!book) throw new Error("Book not found");
    const pages = await pagesForBook(ctx, args.bookId);
    for (const page of pages) {
      await ctx.db.patch("pages", page._id, { status: "pending" });
      await queueOcr(ctx, book, page);
    }
    await syncBookPageSummary(ctx, args.bookId);
    await refreshBookComparison(ctx, args.bookId);
    return pages.length;
  },
});

/** Backfill cached page summary counts on `books` in batches. Idempotent. */
export const backfillBookSummaries = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())), batchSize: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const batch = await ctx.db
      .query("books")
      .paginate({ cursor: args.cursor ?? null, numItems: args.batchSize ?? 50 });
    let updated = 0;
    for (const book of batch.page) {
      const { pageCount, processedCount, totalWordCount } = summarizePages(await pagesForBook(ctx, book._id));
      if (
        book.pageCount !== pageCount ||
        book.processedCount !== processedCount ||
        book.totalWordCount !== totalWordCount
      ) {
        await ctx.db.patch("books", book._id, { pageCount, processedCount, totalWordCount });
        updated++;
      }
    }
    return {
      updated,
      scanned: batch.page.length,
      isDone: batch.isDone,
      continueCursor: batch.continueCursor,
    };
  },
});

/** Backfill materialized `bookComparisons` rows in batches. Idempotent. */
export const backfillBookComparisons = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())), batchSize: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const batch = await ctx.db
      .query("books")
      .paginate({ cursor: args.cursor ?? null, numItems: args.batchSize ?? 25 });
    let updated = 0;
    for (const book of batch.page) {
      if (await refreshBookComparison(ctx, book._id)) updated++;
    }
    return {
      updated,
      scanned: batch.page.length,
      isDone: batch.isDone,
      continueCursor: batch.continueCursor,
    };
  },
});
