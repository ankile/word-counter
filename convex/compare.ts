/**
 * The reader's measured books, side by side on difficulty (convex/difficulty.ts has the measures).
 * Precomputed into `bookComparisons` on writes so `compare.list` reads one small doc per comparable book.
 */

import type { Doc, Id } from "./_generated/dataModel";
import { query, type MutationCtx } from "./_generated/server";
import { requireUserId } from "./auth";
import { bookDifficulty } from "./difficulty";
import { LEMMATIZER_VERSION } from "./lemmaCore";
import { MIN_VOCABULARY_PAGES, type GrowthCurve } from "./vocabulary";

function resolveBookLanguage(book: Pick<Doc<"books">, "language">, processed: Pick<Doc<"pages">, "language">[]): string {
  if (book.language) return book.language;
  const votes = new Map<string, number>();
  for (const { language } of processed) if (language) votes.set(language, (votes.get(language) ?? 0) + 1);
  return [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "";
}

/** Delete a book's materialized comparison row if present. */
export async function deleteBookComparison(ctx: MutationCtx, bookId: Id<"books">) {
  const existing = await ctx.db
    .query("bookComparisons")
    .withIndex("by_book", (q) => q.eq("bookId", bookId))
    .unique();
  if (existing) await ctx.db.delete("bookComparisons", existing._id);
}

/** Recompute and store (or delete) a book's materialized comparison row from its pages and lemmas. */
export async function refreshBookComparison(ctx: MutationCtx, bookId: Id<"books">) {
  const existing = await ctx.db
    .query("bookComparisons")
    .withIndex("by_book", (q) => q.eq("bookId", bookId))
    .unique();
  const book = await ctx.db.get("books", bookId);
  if (!book || book.processedCount < MIN_VOCABULARY_PAGES) {
    if (existing) await ctx.db.delete("bookComparisons", existing._id);
    return false;
  }

  const [allPages, allLemmaRows] = await Promise.all([
    ctx.db
      .query("pages")
      .withIndex("by_book_and_page_number", (q) => q.eq("bookId", bookId))
      .collect(),
    ctx.db
      .query("pageLemmas")
      .withIndex("by_book", (q) => q.eq("bookId", bookId))
      .collect(),
  ]);
  const pages = allPages.filter((p) => p.status === "done");
  if (pages.length < MIN_VOCABULARY_PAGES) {
    if (existing) await ctx.db.delete("bookComparisons", existing._id);
    return false;
  }
  const pageLemmasMap = new Map(
    allLemmaRows
      .filter((r) => r.lemmatizerVersion === LEMMATIZER_VERSION)
      .map((r) => [r.pageId, r] as const)
  );
  const difficulty = bookDifficulty(
    pages.map((p) => ({
      ...p,
      wordCount: p.wordCount!,
      extractedText: p.extractedText!,
      pageLemmas: pageLemmasMap.get(p._id),
    })),
    book.totalPages,
    resolveBookLanguage(book, pages)
  );
  if (!difficulty) {
    if (existing) await ctx.db.delete("bookComparisons", existing._id);
    return false;
  }

  const record = {
    ownerId: book.ownerId,
    bookId: book._id,
    bookCreatedAt: book._creationTime,
    title: book.title,
    author: book.author ?? null,
    difficulty,
  };
  if (existing) {
    await ctx.db.patch("bookComparisons", existing._id, record);
  } else {
    await ctx.db.insert("bookComparisons", record);
  }
  return true;
}

/** The signed-in reader's books that can be compared, in the order they were added (so each keeps its colour). */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const ownerId = await requireUserId(ctx);
    const rows = await ctx.db
      .query("bookComparisons")
      .withIndex("by_owner", (q) => q.eq("ownerId", ownerId))
      .collect();
    return rows
      .sort((a, b) => a.bookCreatedAt - b.bookCreatedAt)
      .map((row) => ({
        _id: row.bookId,
        title: row.title,
        author: row.author,
        ...row.difficulty,
        curve: row.difficulty.curve as GrowthCurve,
        lemmas: row.difficulty.lemmas
          ? { ...row.difficulty.lemmas, curve: row.difficulty.lemmas.curve as GrowthCurve }
          : null,
      }));
  },
});
