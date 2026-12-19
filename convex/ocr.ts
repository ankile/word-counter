import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { refreshBookComparison } from "./compare";
import { deletePageLemmas, queueBookLemmas } from "./lemmas";
import { syncBookPageSummary, upsertPageBoundingBoxes } from "./pages";
import { boundingBox, pageStatus, readability } from "./validators";

export const updatePageStatus = internalMutation({
  args: {
    id: v.id("pages"),
    status: pageStatus,
    extractedText: v.optional(v.string()),
    wordCount: v.optional(v.number()),
    countingVersion: v.optional(v.number()),
    language: v.optional(v.string()),
    error: v.optional(v.string()),
    boundingBoxes: v.optional(v.array(boundingBox)),
    readability: v.optional(readability),
  },
  handler: async (ctx, args) => {
    const { id, boundingBoxes, ...updates } = args;
    const page = await ctx.db.get("pages", id);
    await deletePageLemmas(ctx, id);
    if (page) {
      await upsertPageBoundingBoxes(ctx, page.bookId, id, boundingBoxes);
    }
    // Absent optional fields are written as undefined, which clears stale results from a previous run
    await ctx.db.patch("pages", id, {
      extractedText: undefined,
      wordCount: undefined,
      countingVersion: undefined,
      language: undefined,
      error: undefined,
      hasBoundingBoxes: (boundingBoxes?.length ?? 0) > 0,
      readability: undefined,
      lemmaOverrides: undefined,
      lemmaOverridesVersion: undefined,
      ...updates,
    });
    if (page) {
      await syncBookPageSummary(ctx, page.bookId);
      await refreshBookComparison(ctx, page.bookId);
      if (updates.status === "done") {
        await queueBookLemmas(ctx, page.bookId);
      }
    }
  },
});
