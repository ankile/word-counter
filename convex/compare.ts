/**
 * The reader's measured books, side by side on difficulty (convex/difficulty.ts has the measures).
 */

import { query } from "./_generated/server";
import { requireUserId } from "./auth";
import { resolveLanguage } from "./books";
import { bookDifficulty } from "./difficulty";
import { pageLemmasForBook } from "./lemmas";
import { pagesForBook } from "./pages";
import { MIN_VOCABULARY_PAGES } from "./vocabulary";

/** The signed-in reader's books that can be compared, in the order they were added (so each keeps its colour). */
export const list = query({
  args: {},
  handler: async (ctx) => {
    const ownerId = await requireUserId(ctx);
    const books = await ctx.db
      .query("books")
      .withIndex("by_owner_and_tracker_book_id", (q) => q.eq("ownerId", ownerId))
      .collect();
    const eligible = books
      .filter((book) => book.processedCount >= MIN_VOCABULARY_PAGES)
      .sort((a, b) => a._creationTime - b._creationTime);
    const results = await Promise.all(
      eligible.map(async (book) => {
        const pages = (await pagesForBook(ctx, book._id)).filter((p) => p.status === "done");
        if (pages.length < MIN_VOCABULARY_PAGES) return null;
        const pageLemmasMap = await pageLemmasForBook(ctx, book._id);
        const difficulty = bookDifficulty(
          pages.map((p) => ({
            ...p,
            wordCount: p.wordCount!,
            extractedText: p.extractedText!,
            pageLemmas: pageLemmasMap.get(p._id),
          })),
          book.totalPages,
          resolveLanguage(book, pages)
        );
        return difficulty ? { _id: book._id, title: book.title, author: book.author ?? null, ...difficulty } : null;
      })
    );
    return results.flatMap((r) => (r ? [r] : []));
  },
});
