"use node";

import { v } from "convex/values";
import winkLemmatizer from "wink-lemmatizer";
import { internal } from "./_generated/api";
import { env, internalAction } from "./_generated/server";
import {
  buildPageLemmaData,
  buildPageOverrides,
  buildPass1UserPrompt,
  buildPass2UserPrompt,
  collectBookForms,
  collectPass2Candidates,
  DEFAULT_LEMMA_MODEL,
  LEMMATIZER_VERSION,
  PASS1_BATCH_SIZE,
  PASS1_SCHEMA,
  PASS1_SYSTEM_PROMPT,
  PASS2_BATCH_SIZE,
  PASS2_SCHEMA,
  PASS2_SYSTEM_PROMPT,
  validatePass1Response,
  validatePass2Response,
  type BookFormSample,
  type LemmaFormEntry,
  type Pass2Candidate,
  type Pass2Resolution,
  type RawPass1Item,
} from "./lemmaCore";

const ANTHROPIC_API_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const FALLBACK_BETA = "server-side-fallback-2026-07-01";
const CACHE_LOOKUP_CHUNK = 200;
const MAX_RETRIES_PER_BATCH = 2;

interface AnthropicResponse {
  stop_reason?: string;
  content?: { type: string; text?: string }[];
}

function chunk<T>(arr: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/** Deterministic English baseline cross-check (logs disagreements on simple unhyphenated words). */
export function englishBaselineDisagreements(entries: readonly LemmaFormEntry[]) {
  const disagreements: { form: string; llmLemmas: string[]; baselineLemma: string }[] = [];
  for (const entry of entries) {
    if (entry.kind !== "word" || entry.lemmas.length !== 1) continue;
    if (entry.form.includes("-") || entry.form.includes("'")) continue;
    const base = entry.form;
    const v = winkLemmatizer.verb(base);
    const n = winkLemmatizer.noun(base);
    const a = winkLemmatizer.adjective(base);
    const baseline = v !== base ? v : n !== base ? n : a !== base ? a : base;
    if (baseline !== entry.lemmas[0]) {
      disagreements.push({ form: entry.form, llmLemmas: entry.lemmas, baselineLemma: baseline });
    }
  }
  return disagreements;
}

async function callAnthropicStructured<T>(
  apiKey: string,
  model: string,
  systemPrompt: string,
  userPrompt: string,
  schema: Record<string, unknown>
): Promise<T> {
  const response = await fetch(ANTHROPIC_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
      "anthropic-beta": FALLBACK_BETA,
    },
    body: JSON.stringify({
      model,
      max_tokens: 16_384,
      fallbacks: "default",
      system: [{ type: "text", text: systemPrompt, cache_control: { type: "ephemeral" } }],
      messages: [{ role: "user", content: userPrompt }],
      output_config: {
        format: {
          type: "json_schema",
          schema,
        },
      },
    }),
  });

  if (!response.ok) {
    throw new Error(`Anthropic API error: ${response.status} - ${await response.text()}`);
  }

  const body = (await response.json()) as AnthropicResponse;
  if (body.stop_reason !== "end_turn") {
    throw new Error(`Unexpected Anthropic stop_reason: ${body.stop_reason ?? "unknown"}`);
  }
  const textBlock = body.content?.find((block) => block.type === "text" && typeof block.text === "string");
  if (!textBlock?.text) {
    throw new Error("Anthropic response missing structured text output");
  }
  return JSON.parse(textBlock.text) as T;
}

async function runPass1Batch(
  apiKey: string,
  model: string,
  language: string,
  forms: BookFormSample[]
): Promise<LemmaFormEntry[]> {
  let pending = forms;
  const collected = new Map<string, LemmaFormEntry>();

  for (let attempt = 0; attempt <= MAX_RETRIES_PER_BATCH && pending.length > 0; attempt++) {
    const result = await callAnthropicStructured<{ items: RawPass1Item[] }>(
      apiKey,
      model,
      PASS1_SYSTEM_PROMPT,
      buildPass1UserPrompt(language, pending),
      PASS1_SCHEMA as unknown as Record<string, unknown>
    );
    const { entries, missing } = validatePass1Response(
      pending.map((f) => f.form),
      result.items
    );
    for (const entry of entries) collected.set(entry.form, entry);
    if (missing.length === 0) {
      pending = [];
      break;
    }
    const missingSet = new Set(missing);
    pending = pending.filter((f) => missingSet.has(f.form));
  }

  if (pending.length > 0) {
    throw new Error(`Pass 1 missed ${pending.length} forms after retries: ${pending.slice(0, 5).map((f) => f.form).join(", ")}`);
  }
  return forms.map((f) => collected.get(f.form)!);
}

async function runPass2Batch(
  apiKey: string,
  model: string,
  language: string,
  candidates: Pass2Candidate[]
): Promise<Pass2Resolution[]> {
  let pending = candidates;
  const collected = new Map<string, Pass2Resolution>();

  for (let attempt = 0; attempt <= MAX_RETRIES_PER_BATCH && pending.length > 0; attempt++) {
    const result = await callAnthropicStructured<{ items: Pass2Resolution[] }>(
      apiKey,
      model,
      PASS2_SYSTEM_PROMPT,
      buildPass2UserPrompt(language, pending),
      PASS2_SCHEMA as unknown as Record<string, unknown>
    );
    const { resolutions, missing } = validatePass2Response(
      pending.map((c) => c.id),
      result.items
    );
    for (const res of resolutions) collected.set(res.id, res);
    if (missing.length === 0) {
      pending = [];
      break;
    }
    const missingSet = new Set(missing);
    pending = pending.filter((c) => missingSet.has(c.id));
  }

  if (pending.length > 0) {
    throw new Error(`Pass 2 missed ${pending.length} occurrences after retries`);
  }
  return candidates.map((c) => collected.get(c.id)!);
}

export const lemmatizeBook = internalAction({
  args: { bookId: v.id("books") },
  handler: async (ctx, args) => {
    const apiKey = (env as Record<string, string | undefined>).ANTHROPIC_API_KEY;
    if (!apiKey) {
      // Leave status unset when running without a cloud API key (e.g. local CLI backfill or e2e tests)
      await ctx.runMutation(internal.lemmas.setBookLemmaStatus, {
        bookId: args.bookId,
        status: undefined,
        error: undefined,
      });
      return;
    }

    const input = await ctx.runQuery(internal.lemmas.getBookForLemmas, { bookId: args.bookId });
    if (!input || input.pages.length === 0) return;

    await ctx.runMutation(internal.lemmas.setBookLemmaStatus, {
      bookId: args.bookId,
      status: "processing",
    });

    const pageTexts = input.pages.map((p) => p.extractedText);
    const bookForms = collectBookForms(pageTexts);
    const formMap = new Map<string, LemmaFormEntry>();

    // 1. Read language-level form cache in bounded chunks
    for (const batch of chunk(bookForms.map((f) => f.form), CACHE_LOOKUP_CHUNK)) {
      const cached = await ctx.runQuery(internal.lemmas.getCachedFormsBatch, {
        language: input.language,
        forms: batch,
        lemmatizerVersion: LEMMATIZER_VERSION,
      });
      for (const entry of cached) formMap.set(entry.form, entry);
    }

    const cacheHits = formMap.size;
    const uncached = bookForms.filter((f) => !formMap.has(f.form));
    const newlyResolved: LemmaFormEntry[] = [];

    // 2. Pass 1 on uncached forms, writing each batch into the language cache immediately
    for (const batch of chunk(uncached, PASS1_BATCH_SIZE)) {
      const entries = await runPass1Batch(apiKey, DEFAULT_LEMMA_MODEL, input.language, batch);
      await ctx.runMutation(internal.lemmas.saveLemmaFormsBatch, {
        language: input.language,
        model: DEFAULT_LEMMA_MODEL,
        lemmatizerVersion: LEMMATIZER_VERSION,
        entries,
      });
      for (const entry of entries) {
        formMap.set(entry.form, entry);
        newlyResolved.push(entry);
      }
    }

    // 3. Pass 2 in-context disambiguation on ambiguous forms & mid-sentence-capitalized collisions
    const pass2Candidates = collectPass2Candidates(pageTexts, formMap);
    const pass2Resolutions: Pass2Resolution[] = [];
    for (const batch of chunk(pass2Candidates, PASS2_BATCH_SIZE)) {
      pass2Resolutions.push(...(await runPass2Batch(apiKey, DEFAULT_LEMMA_MODEL, input.language, batch)));
    }
    const overridesByPage = buildPageOverrides(pass2Candidates, pass2Resolutions);

    // 4. Deterministic baseline cross-check for English audit log
    const disagreements =
      input.language === "en" ? englishBaselineDisagreements(newlyResolved).slice(0, 200) : [];

    // 5. Materialize per-page lemma streams and persist
    const materialized = input.pages.map((p, pageIndex) => {
      const overrides = overridesByPage.get(pageIndex) ?? [];
      const data = buildPageLemmaData(p.extractedText, formMap, overrides);
      return {
        pageId: p.pageId,
        overrides,
        ...data,
      };
    });

    await ctx.runMutation(internal.lemmas.saveBookLemmaResults, {
      bookId: args.bookId,
      language: input.language,
      model: DEFAULT_LEMMA_MODEL,
      lemmatizerVersion: LEMMATIZER_VERSION,
      pages: materialized,
      stats: {
        totalForms: bookForms.length,
        cacheHits,
        pass1Forms: uncached.length,
        pass2Occurrences: pass2Candidates.length,
        disagreements,
      },
    });
  },
});
