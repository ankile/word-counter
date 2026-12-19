import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  bookDifficultyValidator,
  boundingBox,
  lemmaKind,
  lemmaOverride,
  lemmaStatus,
  pageOrigin,
  pageStatus,
  readability,
  wordEstimatePayload,
} from "./validators";

export default defineSchema({
  books: defineTable({
    // Firebase Auth UID of the Book Tracker user who owns this book
    ownerId: v.string(),
    title: v.string(),
    author: v.optional(v.string()),
    createdAt: v.number(),
    // Total pages in the book, from Book Tracker
    totalPages: v.optional(v.number()),
    // Book Tracker document ID (users/{ownerId}/books/{trackerBookId}); absent for books created here
    trackerBookId: v.optional(v.string()),
    finished: v.optional(v.boolean()),
    // Tracker last-read time, or when it was added if never read; orders the library
    activityAt: v.optional(v.number()),
    // Book Tracker catalog links (null when the tracker book isn't linked); read-only mirrors
    editionId: v.optional(v.union(v.string(), v.null())),
    workId: v.optional(v.union(v.string(), v.null())),
    // ISO 639 code from Book Tracker, '' when unknown
    language: v.optional(v.string()),
    // Printed page numbers drawn uniformly from 1..totalPages, in draw order. A slot is open until a
    // random page with that bookPage exists.
    randomSlots: v.optional(v.array(v.number())),
    // Slots drawn from the new pages when the page count grew. Until they're photographed the estimate rests on the
    // old pages only, so sending waits for them.
    growthSlots: v.optional(v.array(v.number())),
    // The last estimate sent to Book Tracker
    published: v.optional(v.object({ publishedAt: v.number(), measuredAt: v.string(), payload: wordEstimatePayload })),
    // Cached page summary counts (kept in sync by syncBookPageSummary) so list/compare don't scan pages
    pageCount: v.number(),
    processedCount: v.number(),
    totalWordCount: v.number(),
    // Lemmatization state for this book's sampled pages
    lemmaStatus: v.optional(lemmaStatus),
    lemmatizerVersion: v.optional(v.number()),
    lemmaModel: v.optional(v.string()),
    lemmaError: v.optional(v.string()),
    lemmaUpdatedAt: v.optional(v.number()),
    lemmaDisagreementCount: v.optional(v.number()),
  }).index("by_owner_and_tracker_book_id", ["ownerId", "trackerBookId"]),

  pages: defineTable({
    bookId: v.id("books"),
    imageStorageId: v.id("_storage"),
    // Upload order within the book, not the printed page number
    pageNumber: v.number(),
    origin: pageOrigin,
    // Printed page number; always set for random pages
    bookPage: v.optional(v.number()),
    // A full page of running text (no chapter start or end, illustration, table or blank space), as the reader
    // marked it; null leaves it to the word-count rule (stats.ts resolveOrdinary)
    ordinary: v.union(v.boolean(), v.null()),
    extractedText: v.optional(v.string()),
    wordCount: v.optional(v.number()),
    // COUNTING_VERSION of the rule that produced wordCount
    countingVersion: v.optional(v.number()),
    // Language Vision detected on the page (ISO 639)
    language: v.optional(v.string()),
    status: pageStatus,
    error: v.optional(v.string()),
    createdAt: v.number(),
    // Whether pageBoundingBoxes holds OCR word boxes for this page
    hasBoundingBoxes: v.boolean(),
    // English pages only
    readability: v.optional(readability),
    // Pass-2 in-context overrides for ambiguous tokens on this page
    lemmaOverrides: v.optional(v.array(lemmaOverride)),
    lemmaOverridesVersion: v.optional(v.number()),
  }).index("by_book_and_page_number", ["bookId", "pageNumber"]),

  // OCR word bounding boxes kept off `pages` so list/compare/book queries don't deserialize ~50 KB/page of vertices
  pageBoundingBoxes: defineTable({
    bookId: v.id("books"),
    pageId: v.id("pages"),
    boxes: v.array(boundingBox),
  })
    .index("by_page", ["pageId"])
    .index("by_book", ["bookId"]),

  // Language-level cache of Pass-1 lemmatizations, shared across all books in that language
  lemmaForms: defineTable({
    language: v.string(),
    form: v.string(),
    kind: lemmaKind,
    lemmas: v.array(v.string()),
    corrected: v.optional(v.string()),
    ambiguous: v.boolean(),
    alternatives: v.array(v.string()),
    model: v.string(),
    lemmatizerVersion: v.number(),
    createdAt: v.number(),
  })
    .index("by_language_form_version", ["language", "form", "lemmatizerVersion"])
    .index("by_version", ["lemmatizerVersion"]),

  // Materialized per-page lemma stream and distinct form kinds so book/compare queries run in O(pages)
  pageLemmas: defineTable({
    bookId: v.id("books"),
    pageId: v.id("pages"),
    lemmatizerVersion: v.number(),
    // Token stream of normalized vocabulary word lemmas (in page order, for Hurlbert rarefaction & growth curves)
    wordLemmas: v.array(v.string()),
    // Distinct lowercased surface forms on this page by kind (for sample-level breakdown stats)
    wordForms: v.array(v.string()),
    properForms: v.array(v.string()),
    ocrErrorForms: v.array(v.string()),
    foreignForms: v.array(v.string()),
    totalForms: v.array(v.string()),
  })
    .index("by_book", ["bookId"])
    .index("by_page", ["pageId"]),

  // Audit log of lemmatization runs and deterministic-baseline disagreements for review
  lemmaRuns: defineTable({
    bookId: v.id("books"),
    language: v.string(),
    model: v.string(),
    lemmatizerVersion: v.number(),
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
    createdAt: v.number(),
  }).index("by_book", ["bookId", "createdAt"]),

  // Materialized difficulty stats per comparable book so compare:list runs in O(books) without scanning pages
  bookComparisons: defineTable({
    ownerId: v.string(),
    bookId: v.id("books"),
    bookCreatedAt: v.number(),
    title: v.string(),
    author: v.union(v.string(), v.null()),
    difficulty: bookDifficultyValidator,
  })
    .index("by_owner", ["ownerId"])
    .index("by_book", ["bookId"]),
});
