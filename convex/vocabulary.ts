/**
 * Vocabulary growth: how many distinct words a book uses, extrapolated from a sample of pages.
 *
 * 1. Rarefaction turns the sampled pages into an order-independent growth curve: V(k) is the expected
 *    number of distinct words in k pages drawn at random from the sample.
 * 2. A Heaps'-law curve with a slowing exponent, log V = a + b·log k + c·(log k)², is fitted by least
 *    squares and extrapolated to the book's page count. (Plain Heaps' law, V = K·k^β, overestimates whole-book
 *    vocabulary by 1.5–2× because the growth exponent keeps falling; see docs/vocabulary.md.)
 * 3. The 95% range uses the error measured on full public-domain novels (log-error sd ≈ 0.72/√n), or the
 *    leave-one-page-out jackknife if this sample is noisier.
 */

import { countWords } from "./textAnalysis";

export const MIN_VOCABULARY_PAGES = 4;
const Z_95 = 1.96;
// Calibrated on 10 Project Gutenberg novels (scripts/validateVocabulary.ts)
export const CALIBRATED_LOG_SD = 0.72;
// Re-calibrated on the same 10 novels after lemmatization (93–98% coverage across n = 4..50)
export const CALIBRATED_LOG_SD_LEMMAS = 0.8;

/** Lowercased word forms: letters and inner apostrophes; hyphenated words split; possessive 's dropped. */
export function vocabularyTokens(text: string): string[] {
  return (
    text
      .toLowerCase()
      .replace(/[‘’]/g, "'")
      .match(/\p{L}+(?:'\p{L}+)*/gu)
      ?.map((word) => word.replace(/'s$/, "")) ?? []
  );
}

function rarefactionFromHistogram(hist: Int32Array, n: number): number[] {
  const result = new Array<number>(n).fill(0);
  for (let d = 1; d <= n; d++) {
    const count = hist[d];
    if (count === 0) continue;
    let missed = 1;
    for (let k = 0; k < n; k++) {
      const num = n - d - k;
      missed = num > 0 ? (missed * num) / (n - k) : 0;
      result[k] += count * (1 - missed);
    }
  }
  return result;
}

/** Precomputed hit probabilities for m pages: table[d][k] = 1 - C(m - d, k + 1) / C(m, k + 1). */
function buildHitProbTable(m: number): Float64Array[] {
  const table: Float64Array[] = new Array(m + 1);
  for (let d = 1; d <= m; d++) {
    const row = new Float64Array(m);
    let missed = 1;
    for (let k = 0; k < m; k++) {
      const num = m - d - k;
      missed = num > 0 ? (missed * num) / (m - k) : 0;
      row[k] = 1 - missed;
    }
    table[d] = row;
  }
  return table;
}

/**
 * Expected distinct words in k random pages out of n, for k = 1..n. A word on d of the n pages is
 * missed by a k-page draw with probability C(n−d, k) / C(n, k).
 */
export function rarefactionCurve(pages: Set<string>[]): number[] {
  const n = pages.length;
  const pagesPerWord = new Map<string, number>();
  for (const page of pages) for (const word of page) pagesPerWord.set(word, (pagesPerWord.get(word) ?? 0) + 1);
  const hist = new Int32Array(n + 1);
  for (const d of pagesPerWord.values()) hist[d]++;
  return rarefactionFromHistogram(hist, n);
}

/** Coefficients [a, b, c] of log V = a + b·log k + c·(log k)². */
export type GrowthCurve = [number, number, number];

/** Precomputed least-squares solver for log y = a + b·log x + c·(log x)² at x = 1..m. */
function makeGrowthCurveFitter(m: number) {
  const lx = new Float64Array(m);
  const lx2 = new Float64Array(m);
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0;
  for (let k = 0; k < m; k++) {
    const l = Math.log(k + 1);
    const l2 = l * l;
    lx[k] = l;
    lx2[k] = l2;
    s0 += 1;
    s1 += l;
    s2 += l2;
    s3 += l2 * l;
    s4 += l2 * l2;
  }
  const c00 = s2 * s4 - s3 * s3;
  const c01 = s2 * s3 - s1 * s4;
  const c02 = s1 * s3 - s2 * s2;
  const c11 = s0 * s4 - s2 * s2;
  const c12 = s1 * s2 - s0 * s3;
  const c22 = s0 * s2 - s1 * s1;
  const invDet = 1 / (s0 * c00 + s1 * c01 + s2 * c02);

  return (ys: ArrayLike<number>): GrowthCurve => {
    const y0 = ys[0];
    let constant = true;
    let r0 = 0, r1 = 0, r2 = 0;
    for (let k = 0; k < m; k++) {
      const y = ys[k];
      if (y !== y0) constant = false;
      const ly = Math.log(y);
      r0 += ly;
      r1 += lx[k] * ly;
      r2 += lx2[k] * ly;
    }
    if (constant) return [Math.log(y0), 0, 0];
    return [
      (c00 * r0 + c01 * r1 + c02 * r2) * invDet,
      (c01 * r0 + c11 * r1 + c12 * r2) * invDet,
      (c02 * r0 + c12 * r1 + c22 * r2) * invDet,
    ];
  };
}

/** Least-squares fit of log y = a + b·log x + c·(log x)² (normal equations, Cramer's rule). */
export function fitGrowthCurve(points: { x: number; y: number }[]): GrowthCurve {
  const logs = points.map(({ x, y }) => [Math.log(x), Math.log(y)] as const);
  const sum = (f: (p: readonly [number, number]) => number) => logs.reduce((s, p) => s + f(p), 0);
  const [s0, s1, s2, s3, s4] = [0, 1, 2, 3, 4].map((e) => sum(([l]) => l ** e));
  const rhs = [0, 1, 2].map((e) => sum(([l, v]) => l ** e * v));
  const m = [
    [s0, s1, s2],
    [s1, s2, s3],
    [s2, s3, s4],
  ];
  const det = (a: number[][]) =>
    a[0][0] * (a[1][1] * a[2][2] - a[1][2] * a[2][1]) -
    a[0][1] * (a[1][0] * a[2][2] - a[1][2] * a[2][0]) +
    a[0][2] * (a[1][0] * a[2][1] - a[1][1] * a[2][0]);
  const d = det(m);
  return [0, 1, 2].map((j) => det(m.map((row, i) => row.map((v, k) => (k === j ? rhs[i] : v)))) / d) as GrowthCurve;
}

/** Fitted distinct words after k pages. Past the curve's peak (if it bends down) vocabulary is held flat. */
export function growthCurveAt([a, b, c]: GrowthCurve, k: number): number {
  const l = Math.log(k);
  const capped = c < 0 ? Math.min(l, -b / (2 * c)) : l;
  return Math.exp(a + b * capped + c * capped * capped);
}

/** Fitted new distinct words on page k. */
export const growthCurveMarginal = (curve: GrowthCurve, k: number) =>
  growthCurveAt(curve, k) - (k > 1 ? growthCurveAt(curve, k - 1) : 0);

/** How well the curve matches the rarefied points it was fitted to (residuals in log space). */
export function fitQuality(curve: GrowthCurve, rarefied: number[]) {
  const logs = rarefied.map(Math.log);
  const residuals = logs.map((y, i) => y - Math.log(growthCurveAt(curve, i + 1)));
  const mean = logs.reduce((s, y) => s + y, 0) / logs.length;
  const ssRes = residuals.reduce((s, r) => s + r * r, 0);
  const ssTot = logs.reduce((s, y) => s + (y - mean) ** 2, 0);
  return {
    r2: ssTot === 0 ? 1 : 1 - ssRes / ssTot,
    rmsResidualPercent: 100 * (Math.exp(Math.sqrt(ssRes / residuals.length)) - 1),
    maxResidualPercent: 100 * Math.max(...residuals.map((r) => Math.abs(Math.exp(r) - 1))),
  };
}

export interface VocabularyOptions {
  /** Maps a page's text (and its index in pageTexts) to the tokens counted as unique vocabulary items. */
  tokenize?: (text: string, pageIndex: number) => string[];
  /** Empirical log-error sd * sqrt(n) calibrated on full novels for this token type. */
  calibratedLogSd?: number;
}

/**
 * The growth curve is in sampled pages, so it is extrapolated to as many of them as hold the book's text: given the
 * book's estimated word count, totalWords / (mean words per sampled page). Hand-picked full pages then don't inflate
 * the projection, and it agrees with wordsPerPage × pageCount. Without a word estimate, to the page count.
 */
export function computeVocabularyStats(
  pageTexts: string[],
  totalPages: number | undefined,
  totalWords?: number,
  options?: VocabularyOptions
) {
  const tokenize = options?.tokenize ?? ((text: string) => vocabularyTokens(text));
  const calibratedLogSd = options?.calibratedLogSd ?? CALIBRATED_LOG_SD;
  // Blank scans still count in random sampling; fit vocabulary to pages containing words.
  const textPages = pageTexts
    .map((text, pageIndex) => ({ text, words: new Set(tokenize(text, pageIndex)) }))
    .filter((p) => p.words.size > 0);
  const n = textPages.length;
  if (n < MIN_VOCABULARY_PAGES) return null;

  const pages = textPages.map((p) => p.words);
  const pagesPerWord = new Map<string, number>();
  for (const page of pages) for (const word of page) pagesPerWord.set(word, (pagesPerWord.get(word) ?? 0) + 1);
  const hist = new Int32Array(n + 1);
  for (const d of pagesPerWord.values()) hist[d]++;
  const rarefied = rarefactionFromHistogram(hist, n);
  const fit = makeGrowthCurveFitter(n)(rarefied);
  const sampledWordsPerPage = textPages.reduce((sum, p) => sum + countWords(p.text), 0) / n;
  const horizon = totalWords === undefined ? totalPages : Math.round(totalWords / sampledWordsPerPage);

  let projection = null;
  if (totalPages !== undefined && horizon !== undefined && horizon >= n) {
    const logEstimate = Math.log(growthCurveAt(fit, horizon));
    const m = n - 1;
    const hitProb = buildHitProbTable(m);
    const fitLoo = makeGrowthCurveFitter(m);
    const looRarefied = new Float64Array(m);
    const leaveOneOut = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const page = pages[i];
      for (const word of page) {
        const d = pagesPerWord.get(word)!;
        hist[d]--;
        if (d > 1) hist[d - 1]++;
      }
      looRarefied.fill(0);
      for (let d = 1; d <= m; d++) {
        const count = hist[d];
        if (count === 0) continue;
        const row = hitProb[d];
        for (let k = 0; k < m; k++) looRarefied[k] += count * row[k];
      }
      leaveOneOut[i] = Math.log(growthCurveAt(fitLoo(looRarefied), horizon));
      for (const word of page) {
        const d = pagesPerWord.get(word)!;
        hist[d]++;
        if (d > 1) hist[d - 1]--;
      }
    }
    let sumLoo = 0;
    for (let i = 0; i < n; i++) sumLoo += leaveOneOut[i];
    const meanLoo = sumLoo / n;
    let sumSq = 0;
    for (let i = 0; i < n; i++) sumSq += (leaveOneOut[i] - meanLoo) ** 2;
    const jackknifeSd = Math.sqrt(((n - 1) / n) * sumSq);
    const calibratedSd = calibratedLogSd / Math.sqrt(n);
    const sd = Math.max(jackknifeSd, calibratedSd);
    projection = {
      totalPages,
      // Sampled pages' worth of text in the book, where the curve is read off (≈ totalPages for an unbiased sample)
      pages: horizon,
      totalWords: totalWords ?? null,
      uniqueWords: Math.round(Math.exp(logEstimate)),
      low: Math.round(Math.exp(logEstimate - Z_95 * sd)),
      high: Math.round(Math.exp(logEstimate + Z_95 * sd)),
      // One-sd uncertainty as ±%: from leaving out each page, and as measured on full novels
      leaveOneOutPercent: 100 * (Math.exp(jackknifeSd) - 1),
      calibratedPercent: 100 * (Math.exp(calibratedSd) - 1),
    };
  }

  const [, b, c] = fit;
  return {
    sampledPages: n,
    // Distinct words across all sampled pages (exact: V(n))
    seenUniqueWords: Math.round(rarefied[n - 1]),
    // Expected distinct words after k sampled pages, and the new words the k-th page adds
    rarefied: rarefied.map((cumulative, i) => ({
      page: i + 1,
      cumulative: Math.round(cumulative * 10) / 10,
      marginal: Math.round((cumulative - (i > 0 ? rarefied[i - 1] : 0)) * 10) / 10,
    })),
    curve: fit,
    fitQuality: fitQuality(fit, rarefied),
    // Local Heaps exponent d log V / d log k at the last sampled page (1 = every word new, 0 = none)
    growthExponent: Math.round((b + 2 * c * Math.log(n)) * 1000) / 1000,
    projection,
  };
}

export type VocabularyStats = NonNullable<ReturnType<typeof computeVocabularyStats>>;
