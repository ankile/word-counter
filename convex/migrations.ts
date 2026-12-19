/**
 * Data migrations, run by hand: npx convex run [--prod] migrations:<name>
 */

import type { Doc } from "./_generated/dataModel";
import { internalMutation } from "./_generated/server";
import { LEMMATIZER_VERSION } from "./lemmaCore";
import { queueBookLemmas } from "./lemmas";
import { queueOcr } from "./pages";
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
    for (const page of await ctx.db.query("pages").collect()) {
      if (page.status === "done" && page.countingVersion !== COUNTING_VERSION) {
        await ctx.db.patch("pages", page._id, { status: "pending" });
        await queueOcr(ctx, (await ctx.db.get("books", page.bookId))!, page);
        queued++;
      }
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
      const sample = await ctx.db
        .query("pages")
        .withIndex("by_book_and_page_number", (q) => q.eq("bookId", book._id))
        .take(MIN_VOCABULARY_PAGES);
      if (sample.length < MIN_VOCABULARY_PAGES) continue;
      if (book.lemmatizerVersion !== LEMMATIZER_VERSION || book.lemmaStatus !== "done") {
        await queueBookLemmas(ctx, book._id, true);
        queued++;
      }
    }
    return queued;
  },
});
