/**
 * Check the unique-word estimator against books whose full vocabulary is known.
 *
 *   mkdir -p /tmp/gutenberg && for id in 1342 2701 1400 345 84 1661 98 2600 11 74; do
 *     curl -sL -o /tmp/gutenberg/$id.txt https://www.gutenberg.org/cache/epub/$id/pg$id.txt; done
 *   node scripts/validateVocabulary.ts /tmp/gutenberg
 *   node scripts/validateVocabulary.ts /tmp/gutenberg --lemmas
 *
 * Splits each novel into 375-word pages, samples n pages (consecutive runs and random draws), and compares
 * the projection to the true distinct-word (or distinct-lemma) count. Reports bias, the sd of the log error
 * (CALIBRATED_LOG_SD = 0.72 for forms, CALIBRATED_LOG_SD_LEMMAS = 0.80 for lemmas in convex/vocabulary.ts),
 * and how often the reported 95% range covers the truth.
 */
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { CALIBRATED_LOG_SD, CALIBRATED_LOG_SD_LEMMAS, computeVocabularyStats, vocabularyTokens } from "../convex/vocabulary.ts";

const require = createRequire(import.meta.url);
const winkLemmatizer = require("wink-lemmatizer") as {
  verb(w: string): string;
  noun(w: string): string;
  adjective(w: string): string;
};

const WORDS_PER_PAGE = 375;
const args = process.argv.slice(2);
const useLemmas = args.includes("--lemmas");
const dir = args.find((a) => !a.startsWith("--"))!;

const lemCache = new Map<string, string>();
function lemmatizeWord(w: string): string {
  let cached = lemCache.get(w);
  if (cached !== undefined) return cached;
  const v = winkLemmatizer.verb(w);
  const n = winkLemmatizer.noun(w);
  const a = winkLemmatizer.adjective(w);
  cached = v !== w ? v : n !== w ? n : a !== w ? a : w;
  lemCache.set(w, cached);
  return cached;
}

const tokenize = useLemmas
  ? (text: string) => vocabularyTokens(text).map(lemmatizeWord)
  : (text: string) => vocabularyTokens(text);
const calibratedLogSd = useLemmas ? CALIBRATED_LOG_SD_LEMMAS : CALIBRATED_LOG_SD;

function pages(file: string): string[] {
  let text = readFileSync(`${dir}/${file}`, "utf8");
  const start = text.search(/\*\*\* ?START OF/i);
  text = text.slice(text.indexOf("\n", start) + 1, text.search(/\*\*\* ?END OF/i));
  const words = text.split(/\s+/).filter(Boolean);
  const result: string[] = [];
  for (let i = 0; i + WORDS_PER_PAGE <= words.length; i += WORDS_PER_PAGE) {
    result.push(words.slice(i, i + WORDS_PER_PAGE).join(" "));
  }
  return result;
}

function seededRandom(seed: number) {
  return () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
}

const results = new Map<number, { logError: number; covered: boolean }[]>();
for (const file of readdirSync(dir).filter((f) => f.endsWith(".txt"))) {
  const book = pages(file);
  const truth = new Set(book.flatMap(tokenize)).size;
  console.log(`${file}: ${book.length} pages, ${truth.toLocaleString()} unique ${useLemmas ? "lemmas" : "words"}`);
  for (const n of [4, 6, 10, 15, 20, 30, 50]) {
    if (n > book.length / 2) continue;
    for (let trial = 0; trial < 16; trial++) {
      let sample: string[];
      if (trial % 2 === 0) {
        const start = Math.floor((trial / 16) * (book.length - n));
        sample = book.slice(start, start + n);
      } else {
        const random = seededRandom(trial + 7);
        sample = [...book.keys()].sort(() => random() - 0.5).slice(0, n).map((i) => book[i]);
      }
      const { uniqueWords, low, high } = computeVocabularyStats(sample, book.length, undefined, {
        tokenize,
        calibratedLogSd,
      })!.projection!;
      const runs = results.get(n) ?? [];
      runs.push({ logError: Math.log(uniqueWords / truth), covered: low <= truth && truth <= high });
      results.set(n, runs);
    }
  }
}

console.log(`\nMode: ${useLemmas ? "lemmas" : "forms"} (CALIBRATED_LOG_SD = ${calibratedLogSd})`);
console.log("  n   bias    sd(log error)   95% range coverage");
for (const [n, runs] of results) {
  const mean = runs.reduce((s, r) => s + r.logError, 0) / runs.length;
  const sd = Math.sqrt(runs.reduce((s, r) => s + (r.logError - mean) ** 2, 0) / runs.length);
  const coverage = runs.filter((r) => r.covered).length / runs.length;
  console.log(
    `${String(n).padStart(3)}   ×${Math.exp(mean).toFixed(2)}   ${sd.toFixed(3).padStart(8)}        ${(100 * coverage).toFixed(0)}%`
  );
}
