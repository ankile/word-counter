/**
 * Pure lemmatization logic: tokenization, Pass 1 & Pass 2 prompt/schema builders,
 * strict response validation, token-to-lemma mapping, and sample breakdowns.
 *
 * Shared by Convex queries/actions, offline tests, and local backfill scripts.
 */

import type { LemmaKind, LemmaOverride } from "./validators";

/**
 * Version of the lemmatization rule and prompt. Bump whenever the tokenization, prompt rules,
 * or schema semantics change so cached forms and page overrides are re-computed cleanly.
 */
export const LEMMATIZER_VERSION = 1;

/** Default model selected by the Phase 1 gold-set benchmark (99.5% kind, >99% effective lemma acc). */
export const DEFAULT_LEMMA_MODEL = "claude-haiku-5-5";

export const PASS1_BATCH_SIZE = 120;
export const PASS2_BATCH_SIZE = 100;

export interface LemmaToken {
  /** 0-based token index within the page's lemmaTokens() stream. */
  index: number;
  /** Original surface form (with quotes/hyphens normalized, casing preserved). */
  raw: string;
  /** Lowercased form key used in lemmaForms cache. */
  form: string;
  /** True when the token starts with an uppercase letter and is NOT sentence-initial. */
  midSentenceCapitalized: boolean;
  /** Compact surrounding snippet preserving original casing and punctuation. */
  snippet: string;
}

export interface BookFormSample {
  form: string;
  count: number;
  surfaceForms: string[];
  midSentenceCapitalized: boolean;
  snippets: string[];
}

export interface LemmaFormEntry {
  form: string;
  kind: LemmaKind;
  lemmas: string[];
  corrected?: string;
  ambiguous: boolean;
  alternatives: string[];
}

export interface Pass2Candidate {
  id: string;
  pageIndex: number;
  tokenIndex: number;
  form: string;
  raw: string;
  sentence: string;
  defaultKind: LemmaKind;
  defaultLemmas: string[];
  alternatives: string[];
}

export interface Pass2Resolution {
  id: string;
  kind: LemmaKind;
  lemmas: string[];
}

// Keep intra-word apostrophes and ASCII hyphens so line-break splits ("wait-ing", "dar-win's")
// and contractions ("didn't") stay intact for the lemmatizer instead of breaking into bogus fragments.
const LEMMA_TOKEN_RE = /\p{L}+(?:['-]\p{L}+)*/gu;
const STARTS_UPPER_RE = /^\p{Lu}/u;
const SENTENCE_BOUNDARY_RE = /(?:^|[.!?…:\n]["'”’»)\]]*\s*)$/;

/** Extract tokens with casing, mid-sentence capitalization signal, and local context snippets. */
export function lemmaTokens(text: string): LemmaToken[] {
  const normalized = text.replace(/[\u2018\u2019]/g, "'").replace(/[\u2010\u2011]/g, "-");
  const matches = [...normalized.matchAll(LEMMA_TOKEN_RE)];
  return matches.map((match, index) => {
    const raw = match[0];
    const start = match.index;
    const before = normalized.slice(Math.max(0, start - 20), start);
    const isSentenceStart = SENTENCE_BOUNDARY_RE.test(before);
    const isAllCaps = raw.length > 1 && raw === raw.toUpperCase() && raw !== raw.toLowerCase();
    const midSentenceCapitalized = STARTS_UPPER_RE.test(raw) && !isSentenceStart && !isAllCaps;
    const snippetStart = Math.max(0, start - 32);
    const snippetEnd = Math.min(normalized.length, start + raw.length + 32);
    const snippet = normalized.slice(snippetStart, snippetEnd).replace(/\s+/g, " ").trim();
    return {
      index,
      raw,
      form: raw.toLowerCase(),
      midSentenceCapitalized,
      snippet,
    };
  });
}

/** Collect all distinct forms across a book's pages, with casings and up to 2 diverse snippets per form. */
export function collectBookForms(pageTexts: string[]): BookFormSample[] {
  const byForm = new Map<
    string,
    {
      form: string;
      count: number;
      surfaceForms: Set<string>;
      midSentenceCapitalized: boolean;
      capSnippet: string | null;
      lowerSnippet: string | null;
      fallbackSnippets: string[];
    }
  >();

  for (const text of pageTexts) {
    for (const tok of lemmaTokens(text)) {
      let entry = byForm.get(tok.form);
      if (!entry) {
        entry = {
          form: tok.form,
          count: 0,
          surfaceForms: new Set(),
          midSentenceCapitalized: false,
          capSnippet: null,
          lowerSnippet: null,
          fallbackSnippets: [],
        };
        byForm.set(tok.form, entry);
      }
      entry.count++;
      entry.surfaceForms.add(tok.raw);
      if (tok.midSentenceCapitalized) {
        entry.midSentenceCapitalized = true;
        if (!entry.capSnippet) entry.capSnippet = tok.snippet;
      } else if (tok.raw === tok.form) {
        if (!entry.lowerSnippet) entry.lowerSnippet = tok.snippet;
      }
      if (entry.fallbackSnippets.length < 2 && !entry.fallbackSnippets.includes(tok.snippet)) {
        entry.fallbackSnippets.push(tok.snippet);
      }
    }
  }

  return [...byForm.values()].map((e) => {
    const snippets: string[] = [];
    if (e.capSnippet) snippets.push(e.capSnippet);
    if (e.lowerSnippet && !snippets.includes(e.lowerSnippet)) snippets.push(e.lowerSnippet);
    for (const s of e.fallbackSnippets) {
      if (snippets.length >= 2) break;
      if (!snippets.includes(s)) snippets.push(s);
    }
    return {
      form: e.form,
      count: e.count,
      surfaceForms: [...e.surfaceForms],
      midSentenceCapitalized: e.midSentenceCapitalized,
      snippets,
    };
  });
}

export const PASS1_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          form: { type: "string" },
          kind: { type: "string", enum: ["word", "proper", "number", "ocr_error", "foreign"] },
          lemmas: { type: "array", items: { type: "string" } },
          corrected: { type: "string" },
          ambiguous: { type: "boolean" },
          alternatives: { type: "array", items: { type: "string" } },
        },
        required: ["form", "kind", "lemmas"],
        additionalProperties: false,
      },
    },
  },
  required: ["items"],
  additionalProperties: false,
} as const;

export const PASS1_SYSTEM_PROMPT = `You are a precise linguistic lemmatizer for book vocabulary analysis (English, Norwegian Bokmål, and other languages).

For each input form (with its observed surface casings and 1-2 short snippets from the book), return one entry with the exact same \`form\` string:
- \`kind\`:
  - "word": normal dictionary word in the book's language (including common demonyms/months like "english", "protestant", "svensk", "august"; contractions; line-break-split real words; em-dash-joined real words).
  - "proper": proper noun (people, characters, deities, places, organizations, titles of books/ships/newspapers, fantasy names, name initials like "j"/"k"/"mr", and possessives of proper nouns like "kvothe's", "ibsens", "sveriges"). Put the normalized lowercase proper name for that single token in \`lemmas\` (e.g. ["kvothe"], ["ibsen"], ["sverige"]).
  - "ocr_error": garbled OCR misread or truncated page-edge fragment (e.g. "tbe", "rnore", "qx"). If it is an unambiguous OCR misread of a real word in context (e.g. "tbe" -> "the", "rnore" -> "more"), set \`corrected\` to the corrected word and \`lemmas\` to its lemma(s); if unrecoverable noise/fragment, omit \`corrected\` and set \`lemmas: []\`.
  - "foreign": non-name word from another language embedded in the text (e.g. French "raison" in English text).
  - "number": Roman numeral (e.g. "iv", "xii") or non-word numeric token.
- \`lemmas\`: lowercase dictionary headword(s), normally 1 element:
  - Verbs -> infinitive (en: walked->walk, caught->catch, swam->swim, could->can; no: spiste->spise, løp->løpe, kjøpt->kjøpe, sitter->sitte).
  - Participles -> base verb (painted->paint, broken->break, malt->male, åpnet->åpne, gående->gå), EXCEPT lexicalized nouns/adjectives with distinct dictionary entries (e.g. "building", "meaning", "wedding", "interesting", "voksen", "berømt", "tilsynelatende").
  - Nouns -> singular indefinite, stripping possessives (dogs->dog, children->child, baker's->baker; no: bilen->bil, husene->hus, føtter->fot, kattens->katt, kvinna->kvinne).
  - Adjectives -> positive indefinite common-gender singular (faster->fast, happiest->happy, worse->bad; no: brune->brun, vakreste->vakker, grønt->grønn, tyngre->tung). Keep -ly adverbs as themselves (slowly->slowly).
  - Pronouns/determiners/articles -> headword (en: an->a, me/my/myself->i, him/his/himself->he, her/herself->she, its/itself->it, us/our->we, your/yourself->you, them/their/themselves->they, these->this, those->that, whom/whose->who; no: et->en, ham/hans->han, henne/hennes->hun, sitt/sine->sin, annet/andre->annen, færre->få, mer/mest->mye, flere/flest->mange; keep det->det, dette->dette, de->de, seg->seg).
  - Contractions -> component lemmas (can't->["can","not"], we're->["we","be"], she's->["she","be"]).
  - Hyphens:
    1. Line-break split of one regular word (un-expected, care-fully, be-lieved, kjøp-te, bygg-ing, skoler-ne): rejoin and lemmatize as ONE word (["unexpected"], ["carefully"], ["believe"], ["kjøpe"], ["bygging"]). If it is a line-break split proper noun (shakes-peare's), kind="proper", lemmas=["shakespeare"].
    2. OCR em-dash joining two separate words (house-she, walked-quickly, bok-men): split into component word lemmas (["house","she"], ["walk","quickly"], ["bok","men"]). If one half is proper or foreign (doctors-smith), keep only the regular word lemma(s) (["doctor"]).
    3. Multi-word ad-hoc hyphenation (up-to-date, out-of-the-way, bird's-eye): split into component lemmas.
    4. Established lexicalized hyphenated compound (well-known, self-made, twenty-first): keep hyphenated lemma (["well-known"], ["self-made"], ["twenty-first"]).
- Only include \`corrected\` when kind is "ocr_error" and recoverable.
- Only include \`ambiguous: true\` and \`alternatives\` when the surface form can reasonably have a different lemma or kind in another sentence of a book (e.g. leaves [leaf/leave], rose [rise/rose], left [left/leave], saw [see/saw], bank [bank/proper], var [være/var]). Omit both when false/empty.

Return EVERY input form exactly once, in the same order.`;

export function languageDisplayName(code: string): string {
  if (code === "en") return "English (en)";
  if (code === "no") return "Norwegian Bokmål (no)";
  return code ? `ISO 639: ${code}` : "Unknown (infer from context)";
}

export function buildPass1UserPrompt(language: string, forms: BookFormSample[]): string {
  const lines = forms.map(
    (f) => `${f.form} | ${f.surfaceForms.join("/")} | ${f.snippets.map((s) => JSON.stringify(s)).join(" ; ")}`
  );
  return `Language: ${languageDisplayName(language)}\nTotal forms: ${forms.length}\n\nForms:\n${lines.join("\n")}`;
}

export interface RawPass1Item {
  form: string;
  kind: LemmaKind;
  lemmas: string[];
  corrected?: string;
  ambiguous?: boolean;
  alternatives?: string[];
}

export function validatePass1Response(
  requestedForms: string[],
  items: RawPass1Item[]
): { entries: LemmaFormEntry[]; missing: string[]; extra: string[] } {
  const requestedSet = new Set(requestedForms);
  const byForm = new Map<string, LemmaFormEntry>();
  const extra: string[] = [];

  for (const item of items) {
    const form = item.form.trim().toLowerCase();
    if (!requestedSet.has(form)) {
      extra.push(form);
      continue;
    }
    if (byForm.has(form)) continue;
    const lemmas = item.lemmas.map((l) => l.trim().toLowerCase()).filter(Boolean);
    const alternatives = (item.alternatives ?? []).map((l) => l.trim().toLowerCase()).filter(Boolean);
    byForm.set(form, {
      form,
      kind: item.kind,
      lemmas,
      ...(item.kind === "ocr_error" && item.corrected?.trim() ? { corrected: item.corrected.trim().toLowerCase() } : {}),
      ambiguous: Boolean(item.ambiguous),
      alternatives,
    });
  }

  const missing = requestedForms.filter((f) => !byForm.has(f));
  const entries = requestedForms.flatMap((f) => {
    const entry = byForm.get(f);
    return entry ? [entry] : [];
  });
  return { entries, missing, extra };
}

export const PASS2_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          kind: { type: "string", enum: ["word", "proper", "number", "ocr_error", "foreign"] },
          lemmas: { type: "array", items: { type: "string" } },
        },
        required: ["id", "kind", "lemmas"],
        additionalProperties: false,
      },
    },
  },
  required: ["items"],
  additionalProperties: false,
} as const;

export const PASS2_SYSTEM_PROMPT = `You are disambiguating specific token occurrences in context from a book.

For each item (id, surface token, candidate lemmas, and the surrounding sentence), choose the exact \`kind\` ("word", "proper", "number", "ocr_error", "foreign") and lowercase dictionary \`lemmas\` for THAT specific occurrence in context.
- For proper nouns (names of people, places, titles, institutions), set kind="proper" and lemmas to the normalized lowercase name.
- For regular words, set kind="word" and lemmas to the lowercase dictionary headword(s) matching the sense used in the sentence (e.g. "left breast" -> ["left"], "she left" -> ["leave"]; "saw the bird" -> ["see"], "used a saw" -> ["saw"]).
- Return EVERY input id exactly once, in the same order.`;

function extractSentence(text: string, tokenRaw: string, tokenApproxOffset: number): string {
  const start = Math.max(0, tokenApproxOffset - 120);
  const end = Math.min(text.length, tokenApproxOffset + tokenRaw.length + 120);
  return text.slice(start, end).replace(/\s+/g, " ").trim();
}

/**
 * Find token occurrences that need Pass-2 disambiguation:
 * 1. Forms marked `ambiguous: true` in the language cache, OR
 * 2. Forms cached as `kind: "word"` that appear capitalized mid-sentence on this page (potential proper noun collision).
 */
export function collectPass2Candidates(
  pageTexts: string[],
  formMap: ReadonlyMap<string, LemmaFormEntry>
): Pass2Candidate[] {
  const candidates: Pass2Candidate[] = [];
  for (let pageIndex = 0; pageIndex < pageTexts.length; pageIndex++) {
    const normalized = pageTexts[pageIndex].replace(/[\u2018\u2019]/g, "'").replace(/[\u2010\u2011]/g, "-");
    const matches = [...normalized.matchAll(LEMMA_TOKEN_RE)];
    const tokens = lemmaTokens(pageTexts[pageIndex]);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      const cached = formMap.get(tok.form);
      if (!cached) continue;
      const properCollision = cached.kind === "word" && tok.midSentenceCapitalized;
      if (!cached.ambiguous && !properCollision) continue;
      candidates.push({
        id: `${pageIndex}:${tok.index}`,
        pageIndex,
        tokenIndex: tok.index,
        form: tok.form,
        raw: tok.raw,
        sentence: extractSentence(normalized, tok.raw, matches[i]?.index ?? 0),
        defaultKind: cached.kind,
        defaultLemmas: cached.lemmas,
        alternatives: cached.alternatives,
      });
    }
  }
  return candidates;
}

export function buildPass2UserPrompt(language: string, candidates: Pass2Candidate[]): string {
  const lines = candidates.map((c) => {
    const opts = [...new Set([...c.defaultLemmas, ...c.alternatives])].join(", ");
    return `${c.id} | ${c.raw} (${c.form}) | candidates: [${opts}] | ${JSON.stringify(c.sentence)}`;
  });
  return `Language: ${languageDisplayName(language)}\nTotal occurrences: ${candidates.length}\n\nOccurrences:\n${lines.join("\n")}`;
}

export function validatePass2Response(
  requestedIds: string[],
  items: Pass2Resolution[]
): { resolutions: Pass2Resolution[]; missing: string[]; extra: string[] } {
  const requestedSet = new Set(requestedIds);
  const byId = new Map<string, Pass2Resolution>();
  const extra: string[] = [];

  for (const item of items) {
    if (!requestedSet.has(item.id)) {
      extra.push(item.id);
      continue;
    }
    if (byId.has(item.id)) continue;
    byId.set(item.id, {
      id: item.id,
      kind: item.kind,
      lemmas: item.lemmas.map((l) => l.trim().toLowerCase()).filter(Boolean),
    });
  }

  const missing = requestedIds.filter((id) => !byId.has(id));
  const resolutions = requestedIds.flatMap((id) => {
    const res = byId.get(id);
    return res ? [res] : [];
  });
  return { resolutions, missing, extra };
}

/** Build per-page sparse overrides (only storing occurrences where Pass 2 differed from Pass 1 cache). */
export function buildPageOverrides(
  candidates: Pass2Candidate[],
  resolutions: Pass2Resolution[]
): Map<number, LemmaOverride[]> {
  const resById = new Map(resolutions.map((r) => [r.id, r]));
  const byPage = new Map<number, LemmaOverride[]>();

  for (const cand of candidates) {
    const res = resById.get(cand.id);
    if (!res) continue;
    const sameKind = res.kind === cand.defaultKind;
    const sameLemmas =
      res.lemmas.length === cand.defaultLemmas.length &&
      res.lemmas.every((l, idx) => l === cand.defaultLemmas[idx]);
    if (sameKind && sameLemmas) continue;
    const list = byPage.get(cand.pageIndex) ?? [];
    list.push({
      index: cand.tokenIndex,
      form: cand.form,
      kind: res.kind,
      lemmas: res.lemmas,
    });
    byPage.set(cand.pageIndex, list);
  }
  return byPage;
}

/** Whether an entry contributes its lemmas to the regular vocabulary/difficulty word set. */
export function countsAsVocabularyWord(kind: LemmaKind, lemmas: readonly string[]): boolean {
  // Recoverable OCR typos fold into their corrected word's lemma so they don't inflate the rare tail;
  // proper nouns, foreign words, numbers, and unrecoverable OCR noise are excluded.
  return (kind === "word" || kind === "ocr_error") && lemmas.length > 0;
}

/** Map a single page's text to its normalized word-lemma token stream using cache + per-page overrides. */
export function mapPageToLemmas(
  text: string,
  formMap: ReadonlyMap<string, LemmaFormEntry>,
  pageOverrides?: readonly LemmaOverride[]
): string[] {
  const overrideByIndex = pageOverrides?.length
    ? new Map(pageOverrides.map((o) => [o.index, o]))
    : null;
  const out: string[] = [];

  for (const tok of lemmaTokens(text)) {
    const override = overrideByIndex?.get(tok.index);
    if (override) {
      if (countsAsVocabularyWord(override.kind, override.lemmas)) {
        for (const lemma of override.lemmas) out.push(lemma);
      }
      continue;
    }
    const cached = formMap.get(tok.form);
    if (!cached) continue;
    if (countsAsVocabularyWord(cached.kind, cached.lemmas)) {
      for (const lemma of cached.lemmas) out.push(lemma);
    }
  }
  return out;
}

export interface PageLemmaData {
  wordLemmas: string[];
  wordForms: string[];
  properForms: string[];
  ocrErrorForms: string[];
  foreignForms: string[];
  totalForms: string[];
}

/** Materialize one page's lemma token stream and distinct form kinds from the cache + Pass-2 overrides. */
export function buildPageLemmaData(
  text: string,
  formMap: ReadonlyMap<string, LemmaFormEntry>,
  pageOverrides?: readonly LemmaOverride[]
): PageLemmaData {
  const overrideByIndex = pageOverrides?.length
    ? new Map(pageOverrides.map((o) => [o.index, o]))
    : null;
  const wordLemmas: string[] = [];
  const wordForms = new Set<string>();
  const properForms = new Set<string>();
  const ocrErrorForms = new Set<string>();
  const foreignForms = new Set<string>();
  const totalForms = new Set<string>();

  for (const tok of lemmaTokens(text)) {
    totalForms.add(tok.form);
    const resolved = overrideByIndex?.get(tok.index) ?? formMap.get(tok.form);
    if (!resolved) continue;
    if (resolved.kind === "word") {
      wordForms.add(tok.form);
      for (const l of resolved.lemmas) wordLemmas.push(l);
    } else if (resolved.kind === "ocr_error") {
      ocrErrorForms.add(tok.form);
      for (const l of resolved.lemmas) wordLemmas.push(l);
    } else if (resolved.kind === "proper") {
      properForms.add(tok.form);
    } else if (resolved.kind === "foreign") {
      foreignForms.add(tok.form);
    }
  }

  return {
    wordLemmas,
    wordForms: [...wordForms],
    properForms: [...properForms],
    ocrErrorForms: [...ocrErrorForms],
    foreignForms: [...foreignForms],
    totalForms: [...totalForms],
  };
}

/** Aggregate sample-level breakdown from materialized per-page lemma records. */
export function computeBreakdownFromPageLemmas(pages: readonly PageLemmaData[]): LemmaBreakdown {
  const allForms = new Set<string>();
  const wordForms = new Set<string>();
  const wordLemmas = new Set<string>();
  const properForms = new Set<string>();
  const ocrErrorForms = new Set<string>();
  const foreignForms = new Set<string>();

  for (const p of pages) {
    for (const f of p.totalForms) allForms.add(f);
    for (const f of p.wordForms) wordForms.add(f);
    for (const l of p.wordLemmas) wordLemmas.add(l);
    for (const f of p.properForms) properForms.add(f);
    for (const f of p.ocrErrorForms) ocrErrorForms.add(f);
    for (const f of p.foreignForms) foreignForms.add(f);
  }

  const seenForms = allForms.size;
  const seenWordForms = wordForms.size;
  const seenWordLemmas = wordLemmas.size;
  const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

  return {
    seenForms,
    seenWordForms,
    seenWordLemmas,
    formsPerLemma: seenWordLemmas > 0 ? round(seenWordForms / seenWordLemmas, 2) : null,
    properNounCount: properForms.size,
    properNounShare: seenForms > 0 ? round(properForms.size / seenForms, 4) : 0,
    ocrNoiseCount: ocrErrorForms.size,
    ocrNoiseShare: seenForms > 0 ? round(ocrErrorForms.size / seenForms, 4) : 0,
    foreignCount: foreignForms.size,
    foreignShare: seenForms > 0 ? round(foreignForms.size / seenForms, 4) : 0,
    unmappedCount: 0,
    coverage: seenForms > 0 ? 1 : 0,
  };
}

export interface LemmaBreakdown {
  seenForms: number;
  seenWordForms: number;
  seenWordLemmas: number;
  formsPerLemma: number | null;
  properNounCount: number;
  properNounShare: number;
  ocrNoiseCount: number;
  ocrNoiseShare: number;
  foreignCount: number;
  foreignShare: number;
  unmappedCount: number;
  /** Fraction of distinct forms in the book that have cached lemma entries (0..1). */
  coverage: number;
}

/** Aggregate sample-level form/lemma/proper/OCR-noise breakdown across a book's pages. */
export function computeLemmaBreakdown(
  pageTexts: string[],
  formMap: ReadonlyMap<string, LemmaFormEntry>,
  pageOverridesList?: (readonly LemmaOverride[] | undefined)[]
): LemmaBreakdown {
  const allForms = new Set<string>();
  const wordForms = new Set<string>();
  const wordLemmas = new Set<string>();
  const properForms = new Set<string>();
  const ocrErrorForms = new Set<string>();
  const foreignForms = new Set<string>();
  const unmappedForms = new Set<string>();

  for (let pageIndex = 0; pageIndex < pageTexts.length; pageIndex++) {
    const overrides = pageOverridesList?.[pageIndex];
    const overrideByIndex = overrides?.length ? new Map(overrides.map((o) => [o.index, o])) : null;
    for (const tok of lemmaTokens(pageTexts[pageIndex])) {
      allForms.add(tok.form);
      const resolved = overrideByIndex?.get(tok.index) ?? formMap.get(tok.form);
      if (!resolved) {
        unmappedForms.add(tok.form);
        continue;
      }
      if (resolved.kind === "word") {
        wordForms.add(tok.form);
        for (const l of resolved.lemmas) wordLemmas.add(l);
      } else if (resolved.kind === "ocr_error") {
        ocrErrorForms.add(tok.form);
        for (const l of resolved.lemmas) wordLemmas.add(l);
      } else if (resolved.kind === "proper") {
        properForms.add(tok.form);
      } else if (resolved.kind === "foreign") {
        foreignForms.add(tok.form);
      }
    }
  }

  const seenForms = allForms.size;
  const seenWordForms = wordForms.size;
  const seenWordLemmas = wordLemmas.size;
  const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;

  return {
    seenForms,
    seenWordForms,
    seenWordLemmas,
    formsPerLemma: seenWordLemmas > 0 ? round(seenWordForms / seenWordLemmas, 2) : null,
    properNounCount: properForms.size,
    properNounShare: seenForms > 0 ? round(properForms.size / seenForms, 4) : 0,
    ocrNoiseCount: ocrErrorForms.size,
    ocrNoiseShare: seenForms > 0 ? round(ocrErrorForms.size / seenForms, 4) : 0,
    foreignCount: foreignForms.size,
    foreignShare: seenForms > 0 ? round(foreignForms.size / seenForms, 4) : 0,
    unmappedCount: unmappedForms.size,
    coverage: seenForms > 0 ? round((seenForms - unmappedForms.size) / seenForms, 4) : 0,
  };
}
