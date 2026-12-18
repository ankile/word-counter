import { describe, expect, test } from "vitest";
import {
  buildPageLemmaData,
  buildPageOverrides,
  buildPass1UserPrompt,
  buildPass2UserPrompt,
  collectBookForms,
  collectPass2Candidates,
  computeBreakdownFromPageLemmas,
  computeLemmaBreakdown,
  countsAsVocabularyWord,
  lemmaTokens,
  mapPageToLemmas,
  validatePass1Response,
  validatePass2Response,
  type LemmaFormEntry,
  type RawPass1Item,
} from "./lemmaCore";

describe("lemmaTokens", () => {
  test("preserves intra-word hyphens and apostrophes, normalizes curly quotes and Unicode hyphens, skips digits", () => {
    const tokens = lemmaTokens("Dar\u2010win\u2019s wait-ing didn't 1984 café—walked");
    expect(tokens.map((t) => t.form)).toEqual(["dar-win's", "wait-ing", "didn't", "café", "walked"]);
    expect(tokens.map((t) => t.index)).toEqual([0, 1, 2, 3, 4]);
  });

  test("flags mid-sentence capitalization but not sentence starts or ALL-CAPS headers", () => {
    const tokens = lemmaTokens("She met Mark in Oslo. BOOK TITLE. Then she left.");
    const byRaw = Object.fromEntries(tokens.map((t) => [t.raw, t.midSentenceCapitalized]));
    expect(byRaw.She).toBe(false);
    expect(byRaw.Mark).toBe(true);
    expect(byRaw.Oslo).toBe(true);
    expect(byRaw.BOOK).toBe(false);
    expect(byRaw.TITLE).toBe(false);
    expect(byRaw.Then).toBe(false);
    expect(byRaw.left).toBe(false);
  });

  test("handles Norwegian Bokmål letters æ, ø, å", () => {
    const tokens = lemmaTokens("Bøker om sjøreiser på Påskeøya i 1947.");
    expect(tokens.map((t) => t.form)).toEqual(["bøker", "om", "sjøreiser", "på", "påskeøya", "i"]);
    expect(tokens.find((t) => t.form === "påskeøya")!.midSentenceCapitalized).toBe(true);
  });
});

describe("collectBookForms", () => {
  test("merges forms across pages and retains both capitalized and lowercase snippets when both appear", () => {
    const forms = collectBookForms([
      "He left a mark on the wall.",
      "Later Mark returned to inspect the mark.",
    ]);
    const mark = forms.find((f) => f.form === "mark")!;
    expect(mark.count).toBe(3);
    expect(mark.midSentenceCapitalized).toBe(true);
    expect(new Set(mark.surfaceForms)).toEqual(new Set(["mark", "Mark"]));
    expect(mark.snippets.length).toBe(2);
    expect(mark.snippets.some((s) => s.includes("Mark"))).toBe(true);
    expect(mark.snippets.some((s) => s.includes("mark"))).toBe(true);
  });
});

describe("validatePass1Response", () => {
  test("normalizes valid responses in request order and reports missing and extra forms", () => {
    const raw: RawPass1Item[] = [
      { form: "Walked", kind: "word", lemmas: [" Walk "] },
      { form: "tbe", kind: "ocr_error", lemmas: ["the"], corrected: "THE" },
      { form: "bogus", kind: "word", lemmas: ["bogus"] },
    ];
    const result = validatePass1Response(["tbe", "walked", "leaves"], raw);
    expect(result.missing).toEqual(["leaves"]);
    expect(result.extra).toEqual(["bogus"]);
    expect(result.entries).toEqual([
      { form: "tbe", kind: "ocr_error", lemmas: ["the"], corrected: "the", ambiguous: false, alternatives: [] },
      { form: "walked", kind: "word", lemmas: ["walk"], ambiguous: false, alternatives: [] },
    ]);
  });

  test("drops corrected field when kind is not ocr_error and deduplicates repeated forms", () => {
    const raw: RawPass1Item[] = [
      { form: "leaves", kind: "word", lemmas: ["leaf"], corrected: "ignored", ambiguous: true, alternatives: ["Leave"] },
      { form: "leaves", kind: "word", lemmas: ["leave"] },
    ];
    const result = validatePass1Response(["leaves"], raw);
    expect(result.missing).toEqual([]);
    expect(result.entries).toEqual([
      { form: "leaves", kind: "word", lemmas: ["leaf"], ambiguous: true, alternatives: ["leave"] },
    ]);
  });
});

describe("Pass 2 disambiguation and sparse overrides", () => {
  const formMap = new Map<string, LemmaFormEntry>([
    ["she", { form: "she", kind: "word", lemmas: ["she"], ambiguous: false, alternatives: [] }],
    ["left", { form: "left", kind: "word", lemmas: ["leave"], ambiguous: true, alternatives: ["left"] }],
    ["her", { form: "her", kind: "word", lemmas: ["she"], ambiguous: false, alternatives: [] }],
    ["mark", { form: "mark", kind: "word", lemmas: ["mark"], ambiguous: false, alternatives: [] }],
    ["saw", { form: "saw", kind: "word", lemmas: ["see"], ambiguous: true, alternatives: ["saw"] }],
  ]);

  test("selects both ambiguous forms and mid-sentence capitalized collisions with cached words", () => {
    const pages = ["She left her left mark.", "She saw Mark."];
    const candidates = collectPass2Candidates(pages, formMap);
    // Page 0: "left" (idx 1), "left" (idx 3); Page 1: "saw" (idx 1), "Mark" (idx 2, mid-sentence capitalized word)
    expect(candidates.map((c) => `${c.id}:${c.raw}`)).toEqual([
      "0:1:left",
      "0:3:left",
      "1:1:saw",
      "1:2:Mark",
    ]);

    const prompt = buildPass2UserPrompt("en", candidates);
    expect(prompt).toContain("0:3 | left (left)");
    expect(prompt).toContain("1:2 | Mark (mark)");
  });

  test("validates Pass 2 response and keeps only overrides that differ from Pass 1 defaults", () => {
    const pages = ["She left her left mark.", "She saw Mark."];
    const candidates = collectPass2Candidates(pages, formMap);
    const { resolutions, missing, extra } = validatePass2Response(
      candidates.map((c) => c.id),
      [
        { id: "0:1", kind: "word", lemmas: ["leave"] }, // matches Pass 1 default -> omitted
        { id: "0:3", kind: "word", lemmas: ["left"] }, // differs -> stored
        { id: "1:1", kind: "word", lemmas: ["see"] }, // matches Pass 1 default -> omitted
        { id: "1:2", kind: "proper", lemmas: ["mark"] }, // differs (proper!) -> stored
        { id: "9:9", kind: "word", lemmas: ["extra"] },
      ]
    );
    expect(missing).toEqual([]);
    expect(extra).toEqual(["9:9"]);

    const overrides = buildPageOverrides(candidates, resolutions);
    expect(overrides.get(0)).toEqual([{ index: 3, form: "left", kind: "word", lemmas: ["left"] }]);
    expect(overrides.get(1)).toEqual([{ index: 2, form: "mark", kind: "proper", lemmas: ["mark"] }]);

    // Mapping with overrides resolves both senses of "left" on page 0 and drops proper "Mark" on page 1
    expect(mapPageToLemmas(pages[0], formMap, overrides.get(0))).toEqual(["she", "leave", "she", "left", "mark"]);
    expect(mapPageToLemmas(pages[1], formMap, overrides.get(1))).toEqual(["she", "see"]);
  });
});

describe("recorded offline Pass-1 + Pass-2 fixture", () => {
  // Synthetic public-domain-style bilingual fixture exercising every kind, hyphenation, contraction, and OCR noise
  const pageTexts = [
    "Kvothe walked quickly; he didn't see tbe leaves falling from un-expected trees. qx",
    "She pointed at her left shoulder and spoke of raison d'être while walking.",
  ];

  const recordedPass1: RawPass1Item[] = [
    { form: "kvothe", kind: "proper", lemmas: ["kvothe"] },
    { form: "walked", kind: "word", lemmas: ["walk"] },
    { form: "quickly", kind: "word", lemmas: ["quickly"] },
    { form: "he", kind: "word", lemmas: ["he"] },
    { form: "didn't", kind: "word", lemmas: ["do", "not"] },
    { form: "see", kind: "word", lemmas: ["see"] },
    { form: "tbe", kind: "ocr_error", lemmas: ["the"], corrected: "the" },
    { form: "leaves", kind: "word", lemmas: ["leaf"], ambiguous: true, alternatives: ["leave"] },
    { form: "falling", kind: "word", lemmas: ["fall"] },
    { form: "from", kind: "word", lemmas: ["from"] },
    { form: "un-expected", kind: "word", lemmas: ["unexpected"] },
    { form: "trees", kind: "word", lemmas: ["tree"] },
    { form: "qx", kind: "ocr_error", lemmas: [] },
    { form: "she", kind: "word", lemmas: ["she"] },
    { form: "pointed", kind: "word", lemmas: ["point"] },
    { form: "at", kind: "word", lemmas: ["at"] },
    { form: "her", kind: "word", lemmas: ["she"] },
    { form: "left", kind: "word", lemmas: ["leave"], ambiguous: true, alternatives: ["left"] },
    { form: "shoulder", kind: "word", lemmas: ["shoulder"] },
    { form: "and", kind: "word", lemmas: ["and"] },
    { form: "spoke", kind: "word", lemmas: ["speak"] },
    { form: "of", kind: "word", lemmas: ["of"] },
    { form: "raison", kind: "foreign", lemmas: ["raison"] },
    { form: "d'être", kind: "foreign", lemmas: ["d'être"] },
    { form: "while", kind: "word", lemmas: ["while"] },
    { form: "walking", kind: "word", lemmas: ["walk"] },
  ];

  test("maps pages cleanly, merges inflections, folds recoverable OCR typos, excludes proper/foreign/unrecoverable OCR", () => {
    const bookForms = collectBookForms(pageTexts);
    expect(buildPass1UserPrompt("en", bookForms)).toContain("Language: English (en)");

    const { entries, missing } = validatePass1Response(
      bookForms.map((f) => f.form),
      recordedPass1
    );
    expect(missing).toEqual([]);
    const formMap = new Map(entries.map((e) => [e.form, e]));

    const overrides = [undefined, [{ index: 4, form: "left", kind: "word" as const, lemmas: ["left"] }]];
    const page0Lemmas = mapPageToLemmas(pageTexts[0], formMap, overrides[0]);
    const page1Lemmas = mapPageToLemmas(pageTexts[1], formMap, overrides[1]);

    // Kvothe (proper) and qx (unrecoverable OCR) dropped; tbe folded into "the"; didn't -> do, not; un-expected -> unexpected
    expect(page0Lemmas).toEqual(["walk", "quickly", "he", "do", "not", "see", "the", "leaf", "fall", "from", "unexpected", "tree"]);
    // raison + d'être (foreign) dropped; left overridden to "left"; walking -> walk (same lemma as walked!)
    expect(page1Lemmas).toEqual(["she", "point", "at", "she", "left", "shoulder", "and", "speak", "of", "while", "walk"]);

    const breakdownDirect = computeLemmaBreakdown(pageTexts, formMap, overrides);
    const materialized = pageTexts.map((t, i) => buildPageLemmaData(t, formMap, overrides[i]));
    const breakdownMaterialized = computeBreakdownFromPageLemmas(materialized);

    expect(breakdownMaterialized).toEqual(breakdownDirect);
    expect(breakdownDirect.seenForms).toBe(26);
    expect(breakdownDirect.properNounCount).toBe(1); // kvothe
    expect(breakdownDirect.ocrNoiseCount).toBe(2); // tbe, qx
    expect(breakdownDirect.foreignCount).toBe(2); // raison, d'être
    expect(breakdownDirect.seenWordForms).toBe(21);
    // "walked"+"walking" -> "walk", "she"+"her" -> "she", "didn't" -> "do"+"not", "tbe" -> "the"
    expect(breakdownDirect.seenWordLemmas).toBe(21);
    expect(breakdownDirect.coverage).toBe(1);
    expect(countsAsVocabularyWord("proper", ["kvothe"])).toBe(false);
    expect(countsAsVocabularyWord("ocr_error", [])).toBe(false);
    expect(countsAsVocabularyWord("ocr_error", ["the"])).toBe(true);
  });
});
