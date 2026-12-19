import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, mutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requireOwnedBook } from "./auth";
import { resolveLanguage } from "./books";
import { LEMMATIZER_VERSION } from "./lemmaCore";
import { pagesForBook } from "./pages";
import { lemmaKind, lemmaOverride, lemmaStatus } from "./validators";
import { MIN_VOCABULARY_PAGES } from "./vocabulary";

/** Load materialized per-page lemma records for a book at the current LEMMATIZER_VERSION, keyed by pageId. */
export async function pageLemmasForBook(ctx: QueryCtx, bookId: Id<"books">) {
  const rows = await ctx.db
    .query("pageLemmas")
    .withIndex("by_book", (q) => q.eq("bookId", bookId))
    .collect();
  return new Map(
    rows
      .filter((r) => r.lemmatizerVersion === LEMMATIZER_VERSION)
      .map((r) => [r.pageId, r] as const)
  );
}

/** Delete a page's materialized lemma row (called when a page is deleted or re-OCR'd). */
export async function deletePageLemmas(ctx: MutationCtx, pageId: Id<"pages">) {
  const existing = await ctx.db
    .query("pageLemmas")
    .withIndex("by_page", (q) => q.eq("pageId", pageId))
    .unique();
  if (existing) await ctx.db.delete("pageLemmas", existing._id);
}

/** Schedule lemmatization for a book if it has enough processed pages and isn't already processing. */
export async function queueBookLemmas(ctx: MutationCtx, bookId: Id<"books">, force = false) {
  const book = await ctx.db.get("books", bookId);
  if (!book) return;
  if (!force && book.lemmaStatus === "processing") return;
  const pages = (await pagesForBook(ctx, bookId)).filter((p) => p.status === "done" && (p.extractedText?.length ?? 0) > 0);
  if (pages.length < MIN_VOCABULARY_PAGES) return;
  await ctx.db.patch("books", bookId, { lemmaStatus: "pending", lemmaError: undefined });
  await ctx.scheduler.runAfter(0, internal.lemmasAction.lemmatizeBook, { bookId });
}

/** Owner-triggered re-computation of lemma vocabulary for a book. */
export const recomputeForBook = mutation({
  args: { bookId: v.id("books") },
  handler: async (ctx, args) => {
    await requireOwnedBook(ctx, args.bookId);
    await queueBookLemmas(ctx, args.bookId, true);
  },
});

/** Load a book and its processed pages for lemmatization (used by lemmasAction and local backfill CLI). */
export const getBookForLemmas = internalQuery({
  args: { bookId: v.id("books") },
  handler: async (ctx, args) => {
    const book = await ctx.db.get("books", args.bookId);
    if (!book) return null;
    const pages = (await pagesForBook(ctx, args.bookId)).filter((p) => p.status === "done");
    const language = resolveLanguage(book, pages) || "en";
    return {
      bookId: book._id,
      title: book.title,
      language,
      pages: pages.map((p) => ({
        pageId: p._id,
        pageNumber: p.pageNumber,
        extractedText: p.extractedText ?? "",
      })),
    };
  },
});

/** List all books that have enough processed pages to lemmatize (used by local backfill & migrations). */
export const listBooksForLemmatization = internalQuery({
  args: { onlyStale: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    // Group done pages once instead of querying pages per book across the whole library
    const allPages = await ctx.db.query("pages").collect();
    const pagesByBook = new Map<Id<"books">, typeof allPages>();
    for (const page of allPages) {
      if (page.status !== "done" || (page.extractedText?.trim().length ?? 0) === 0) continue;
      const list = pagesByBook.get(page.bookId) ?? [];
      list.push(page);
      pagesByBook.set(page.bookId, list);
    }

    const eligible = [...pagesByBook.entries()].filter(([, pages]) => pages.length >= MIN_VOCABULARY_PAGES);
    const rows = await Promise.all(
      eligible.map(async ([bookId, pages]) => {
        const [book, existing] = await Promise.all([
          ctx.db.get("books", bookId),
          pageLemmasForBook(ctx, bookId),
        ]);
        if (!book) return null;
        const stale =
          book.lemmatizerVersion !== LEMMATIZER_VERSION ||
          book.lemmaStatus !== "done" ||
          pages.some((p) => !existing.has(p._id));
        if (args.onlyStale && !stale) return null;
        return {
          bookId: book._id,
          title: book.title,
          language: resolveLanguage(book, pages) || "en",
          donePages: pages.length,
          stale,
          lemmaStatus: book.lemmaStatus ?? null,
        };
      })
    );
    return rows.flatMap((r) => (r ? [r] : []));
  },
});

/** Look up a batch of lowercased forms in the language-level cache at LEMMATIZER_VERSION. */
export const getCachedFormsBatch = internalQuery({
  args: {
    language: v.string(),
    forms: v.array(v.string()),
    lemmatizerVersion: v.number(),
  },
  handler: async (ctx, args) => {
    const found = await Promise.all(
      args.forms.map((form) =>
        ctx.db
          .query("lemmaForms")
          .withIndex("by_language_form_version", (q) =>
            q.eq("language", args.language).eq("form", form).eq("lemmatizerVersion", args.lemmatizerVersion)
          )
          .unique()
      )
    );
    return found.flatMap((row) =>
      row
        ? [
            {
              form: row.form,
              kind: row.kind,
              lemmas: row.lemmas,
              corrected: row.corrected,
              ambiguous: row.ambiguous,
              alternatives: row.alternatives,
            },
          ]
        : []
    );
  },
});

/** Upsert a batch of Pass-1 form lemmatizations into the shared language cache. Idempotent. */
export const saveLemmaFormsBatch = internalMutation({
  args: {
    language: v.string(),
    model: v.string(),
    lemmatizerVersion: v.number(),
    entries: v.array(
      v.object({
        form: v.string(),
        kind: lemmaKind,
        lemmas: v.array(v.string()),
        corrected: v.optional(v.string()),
        ambiguous: v.boolean(),
        alternatives: v.array(v.string()),
      })
    ),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    for (const entry of args.entries) {
      const existing = await ctx.db
        .query("lemmaForms")
        .withIndex("by_language_form_version", (q) =>
          q.eq("language", args.language).eq("form", entry.form).eq("lemmatizerVersion", args.lemmatizerVersion)
        )
        .unique();
      if (existing) {
        await ctx.db.patch("lemmaForms", existing._id, {
          kind: entry.kind,
          lemmas: entry.lemmas,
          corrected: entry.corrected,
          ambiguous: entry.ambiguous,
          alternatives: entry.alternatives,
          model: args.model,
          createdAt: now,
        });
      } else {
        await ctx.db.insert("lemmaForms", {
          language: args.language,
          form: entry.form,
          kind: entry.kind,
          lemmas: entry.lemmas,
          corrected: entry.corrected,
          ambiguous: entry.ambiguous,
          alternatives: entry.alternatives,
          model: args.model,
          lemmatizerVersion: args.lemmatizerVersion,
          createdAt: now,
        });
      }
    }
  },
});

export const setBookLemmaStatus = internalMutation({
  args: {
    bookId: v.id("books"),
    status: v.optional(lemmaStatus),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const book = await ctx.db.get("books", args.bookId);
    if (!book) return;
    await ctx.db.patch("books", args.bookId, {
      lemmaStatus: args.status,
      lemmaError: args.error,
    });
  },
});

/** Persist a book's per-page materialized lemmas, Pass-2 overrides, status, and audit run record. */
export const saveBookLemmaResults = internalMutation({
  args: {
    bookId: v.id("books"),
    language: v.string(),
    model: v.string(),
    lemmatizerVersion: v.number(),
    pages: v.array(
      v.object({
        pageId: v.id("pages"),
        overrides: v.array(lemmaOverride),
        wordLemmas: v.array(v.string()),
        wordForms: v.array(v.string()),
        properForms: v.array(v.string()),
        ocrErrorForms: v.array(v.string()),
        foreignForms: v.array(v.string()),
        totalForms: v.array(v.string()),
      })
    ),
    stats: v.object({
      totalForms: v.number(),
      cacheHits: v.number(),
      pass1Forms: v.number(),
      pass2Occurrences: v.number(),
      disagreements: v.array(
        v.object({
          form: v.string(),
          llmLemmas: v.array(v.string()),
          baselineLemma: v.string(),
        })
      ),
    }),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    for (const p of args.pages) {
      const pageDoc = await ctx.db.get("pages", p.pageId);
      if (!pageDoc) continue;
      await ctx.db.patch("pages", p.pageId, {
        lemmaOverrides: p.overrides.length > 0 ? p.overrides : undefined,
        lemmaOverridesVersion: args.lemmatizerVersion,
      });

      const existing = await ctx.db
        .query("pageLemmas")
        .withIndex("by_page", (q) => q.eq("pageId", p.pageId))
        .unique();
      const record = {
        bookId: args.bookId,
        pageId: p.pageId,
        lemmatizerVersion: args.lemmatizerVersion,
        wordLemmas: p.wordLemmas,
        wordForms: p.wordForms,
        properForms: p.properForms,
        ocrErrorForms: p.ocrErrorForms,
        foreignForms: p.foreignForms,
        totalForms: p.totalForms,
      };
      if (existing) {
        await ctx.db.patch("pageLemmas", existing._id, record);
      } else {
        await ctx.db.insert("pageLemmas", record);
      }
    }

    await ctx.db.insert("lemmaRuns", {
      bookId: args.bookId,
      language: args.language,
      model: args.model,
      lemmatizerVersion: args.lemmatizerVersion,
      totalForms: args.stats.totalForms,
      cacheHits: args.stats.cacheHits,
      pass1Forms: args.stats.pass1Forms,
      pass2Occurrences: args.stats.pass2Occurrences,
      disagreements: args.stats.disagreements,
      createdAt: now,
    });

    await ctx.db.patch("books", args.bookId, {
      lemmaStatus: "done",
      lemmatizerVersion: args.lemmatizerVersion,
      lemmaModel: args.model,
      lemmaError: undefined,
      lemmaUpdatedAt: now,
      lemmaDisagreementCount: args.stats.disagreements.length,
    });
  },
});
