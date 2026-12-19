import { v, type Infer } from "convex/values";

export const pageStatus = v.union(
  v.literal("pending"),
  v.literal("processing"),
  v.literal("done"),
  v.literal("error")
);

// How a page came to be sampled: picked by hand, or drawn uniformly from the book's pages
export const pageOrigin = v.union(v.literal("chosen"), v.literal("random"));

export const lemmaKind = v.union(
  v.literal("word"),
  v.literal("proper"),
  v.literal("number"),
  v.literal("ocr_error"),
  v.literal("foreign")
);

export const lemmaStatus = v.union(
  v.literal("pending"),
  v.literal("processing"),
  v.literal("done"),
  v.literal("error")
);

// Pass-2 in-context override for one ambiguous token occurrence on a page
export const lemmaOverride = v.object({
  index: v.number(),
  form: v.string(),
  kind: lemmaKind,
  lemmas: v.array(v.string()),
});

// OCR word bounding box, in original image pixel coordinates
export const boundingBox = v.object({
  text: v.string(),
  vertices: v.array(v.object({ x: v.number(), y: v.number() })),
});

export const readability = v.object({
  sentenceCount: v.number(),
  syllableCount: v.number(),
  avgWordsPerSentence: v.number(),
  avgSyllablesPerWord: v.number(),
  fleschReadingEase: v.number(),
  fleschKincaidGrade: v.number(),
  readingLevel: v.string(),
});

// Request of Book Tracker's catalog-setwordestimate callable (docs/book-tracker-word-estimates.md)
export const wordEstimatePayload = v.object({
  bookId: v.string(),
  editionId: v.string(),
  method: v.union(v.literal("random-pages"), v.literal("corrected-chosen")),
  countingVersion: v.number(),
  pageCountBasis: v.number(),
  chosenPages: v.number(),
  randomPages: v.number(),
  ordinaryShare: v.number(),
  wordsPerPage: v.number(),
  wordsPerPageLow: v.number(),
  wordsPerPageHigh: v.number(),
  language: v.string(),
  readability: v.union(v.object({ fleschKincaidGrade: v.number(), fleschReadingEase: v.number() }), v.null()),
  vocabulary: v.union(v.object({ uniqueWords: v.number(), low: v.number(), high: v.number() }), v.null()),
});

const lemmaDifficulty = v.object({
  uniqueLemmas: v.number(),
  uniqueLemmasLow: v.number(),
  uniqueLemmasHigh: v.number(),
  uniqueShare: v.number(),
  uniqueAtCommonLength: v.union(v.number(), v.null()),
  newPerThousandAtCommonLength: v.union(v.number(), v.null()),
  newPerThousandAtEnd: v.number(),
  distinctInRandomWords: v.union(v.number(), v.null()),
  formsPerLemma: v.union(v.number(), v.null()),
  properNounShare: v.number(),
  ocrNoiseShare: v.number(),
  curve: v.array(v.number()),
  wordsPerSampledPage: v.number(),
  sampledWords: v.number(),
  sampledPages: v.number(),
});

// Materialized difficulty summary cached per comparable book so compare:list never scans pages
export const bookDifficultyValidator = v.object({
  provisional: v.boolean(),
  sendable: v.boolean(),
  wordsPerPage: v.number(),
  totalWords: v.number(),
  totalWordsLow: v.number(),
  totalWordsHigh: v.number(),
  uniqueWords: v.number(),
  uniqueWordsLow: v.number(),
  uniqueWordsHigh: v.number(),
  uniqueShare: v.number(),
  uniqueAtCommonLength: v.union(v.number(), v.null()),
  newPerThousandAtCommonLength: v.union(v.number(), v.null()),
  newPerThousandAtEnd: v.number(),
  distinctInRandomWords: v.union(v.number(), v.null()),
  fleschKincaidGrade: v.union(v.number(), v.null()),
  curve: v.array(v.number()),
  wordsPerSampledPage: v.number(),
  sampledWords: v.number(),
  sampledPages: v.number(),
  lemmas: v.union(lemmaDifficulty, v.null()),
});

export type PageStatus = Infer<typeof pageStatus>;
export type PageOrigin = Infer<typeof pageOrigin>;
export type LemmaKind = Infer<typeof lemmaKind>;
export type LemmaStatus = Infer<typeof lemmaStatus>;
export type LemmaOverride = Infer<typeof lemmaOverride>;
export type BoundingBox = Infer<typeof boundingBox>;
export type Readability = Infer<typeof readability>;
export type WordEstimatePayload = Infer<typeof wordEstimatePayload>;
