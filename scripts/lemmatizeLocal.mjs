/**
 * Lemmatize books in Convex using the local `claude` CLI subscription (no ANTHROPIC_API_KEY needed).
 *
 * Uses the exact same Pass 1 + Pass 2 prompts, schemas, language cache (`lemmaForms`),
 * per-page overrides (`pages.lemmaOverrides`), materialized `pageLemmas`, and English
 * `wink-lemmatizer` cross-check as `convex/lemmasAction.ts`.
 *
 * Usage:
 *   npm run lemmatize                     # dev deployment, all stale books
 *   npm run lemmatize -- --prod           # prod deployment, all stale books
 *   npm run lemmatize -- --prod --book <bookId>
 *   npm run lemmatize -- --model claude-opus-5-5 --effort low
 */

import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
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
} from "../convex/lemmaCore.ts";

const require = createRequire(import.meta.url);
const winkLemmatizer = require("wink-lemmatizer");

const CACHE_LOOKUP_CHUNK = 200;
const MAX_RETRIES = 2;

const argv = process.argv.slice(2);
const flagValue = (name) => {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : undefined;
};
const isProd = argv.includes("--prod");
const forceAll = argv.includes("--all");
const onlyBookId = flagValue("--book");
const model = flagValue("--model") ?? DEFAULT_LEMMA_MODEL;
const effort = flagValue("--effort");
const concurrency = Number(flagValue("--concurrency") ?? 2);

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function convexRun(fnName, argsObj) {
  const cmdArgs = ["convex", "run"];
  if (isProd) cmdArgs.push("--prod");
  cmdArgs.push(fnName, JSON.stringify(argsObj));
  const env = { ...process.env, NODE_OPTIONS: "--dns-result-order=ipv4first" };
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const raw = execFileSync("npx", cmdArgs, { encoding: "utf8", maxBuffer: 50 * 1024 * 1024, env });
      const cleaned = raw
        .split("\n")
        .filter((line) => !line.startsWith("[CONVEX"))
        .join("\n")
        .trim();
      return cleaned ? JSON.parse(cleaned) : null;
    } catch (err) {
      lastErr = err;
      if (!String(err.stderr ?? err.message).includes("fetch failed") || attempt === 2) throw err;
    }
  }
  throw lastErr;
}

function callClaudeCli(systemPrompt, userPrompt, schema, overrides = {}) {
  const useModel = overrides.model ?? model;
  const useEffort = "effort" in overrides ? overrides.effort : effort;
  return new Promise((resolve, reject) => {
    const args = [
      "-p",
      "--model", useModel,
      "--tools", "",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--output-format", "json",
      "--json-schema", JSON.stringify(schema),
      "--system-prompt", systemPrompt,
    ];
    if (useEffort) args.push("--effort", useEffort);
    const child = spawn("claude", args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      let parsed = null;
      if (stdout.trim().startsWith("{")) {
        parsed = JSON.parse(stdout);
      }
      if (parsed?.stop_reason === "refusal") {
        const err = new Error(`claude (${useModel}) refused batch`);
        err.refusal = true;
        return reject(err);
      }
      if (code !== 0) {
        return reject(new Error(`claude (${useModel}) exited ${code}: ${stderr || stdout.slice(0, 400)}`));
      }
      if (!parsed || parsed.is_error || parsed.subtype !== "success" || !parsed.structured_output) {
        return reject(
          new Error(
            `claude (${useModel}) failed: subtype=${parsed?.subtype} is_error=${parsed?.is_error} stop=${parsed?.stop_reason} result=${String(parsed?.result ?? "").slice(0, 300)}`
          )
        );
      }
      resolve(parsed.structured_output);
    });
    child.stdin.write(userPrompt);
    child.stdin.end();
  });
}

async function callWithRefusalFallback(systemPrompt, buildPrompt, schema) {
  return await callClaudeCli(systemPrompt, buildPrompt(true), schema).catch(async (err) => {
    if (!err.refusal) throw err;
    console.log("    refusal on primary model; retrying with claude-opus-5-5 (low)...");
    return await callClaudeCli(systemPrompt, buildPrompt(true), schema, {
      model: "claude-opus-5-5",
      effort: "low",
    }).catch(async (err2) => {
      if (!err2.refusal) throw err2;
      console.log("    refusal persisted with snippets; retrying without context snippets...");
      return await callClaudeCli(systemPrompt, buildPrompt(false), schema, {
        model: "claude-opus-5-5",
        effort: "low",
      });
    });
  });
}

async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await worker(items[i], i);
      }
    })
  );
  return results;
}

async function runPass1Batch(language, forms) {
  let pending = forms;
  const collected = new Map();
  for (let attempt = 0; attempt <= MAX_RETRIES && pending.length > 0; attempt++) {
    const res = await callWithRefusalFallback(
      PASS1_SYSTEM_PROMPT,
      (withSnippets) =>
        buildPass1UserPrompt(
          language,
          withSnippets ? pending : pending.map((f) => ({ ...f, snippets: [] }))
        ),
      PASS1_SCHEMA
    );
    const { entries, missing, extra } = validatePass1Response(
      pending.map((f) => f.form),
      res.items
    );
    for (const entry of entries) collected.set(entry.form, entry);
    if (missing.length === 0) {
      pending = [];
      break;
    }
    console.log(`    retry ${attempt + 1}: got ${res.items.length} items (${entries.length} ok, ${missing.length} missing, ${extra.length} extra)`);
    const missingSet = new Set(missing);
    pending = pending.filter((f) => missingSet.has(f.form));
  }
  if (pending.length > 0) {
    throw new Error(`Pass 1 missed ${pending.length} forms: ${pending.slice(0, 5).map((f) => f.form).join(", ")}`);
  }
  return forms.map((f) => collected.get(f.form));
}

async function runPass2Batch(language, candidates) {
  let pending = candidates;
  const collected = new Map();
  for (let attempt = 0; attempt <= MAX_RETRIES && pending.length > 0; attempt++) {
    const res = await callWithRefusalFallback(
      PASS2_SYSTEM_PROMPT,
      (withSnippets) =>
        buildPass2UserPrompt(
          language,
          withSnippets ? pending : pending.map((c) => ({ ...c, sentence: c.raw }))
        ),
      PASS2_SCHEMA
    );
    const { resolutions, missing } = validatePass2Response(
      pending.map((c) => c.id),
      res.items
    );
    for (const item of resolutions) collected.set(item.id, item);
    if (missing.length === 0) {
      pending = [];
      break;
    }
    const missingSet = new Set(missing);
    pending = pending.filter((c) => missingSet.has(c.id));
  }
  if (pending.length > 0) {
    throw new Error(`Pass 2 missed ${pending.length} occurrences`);
  }
  return candidates.map((c) => collected.get(c.id));
}

function englishDisagreements(entries) {
  const out = [];
  for (const entry of entries) {
    if (entry.kind !== "word" || entry.lemmas.length !== 1) continue;
    if (entry.form.includes("-") || entry.form.includes("'")) continue;
    const base = entry.form;
    const v = winkLemmatizer.verb(base);
    const n = winkLemmatizer.noun(base);
    const a = winkLemmatizer.adjective(base);
    const baseline = v !== base ? v : n !== base ? n : a !== base ? a : base;
    if (baseline !== entry.lemmas[0]) {
      out.push({ form: entry.form, llmLemmas: entry.lemmas, baselineLemma: baseline });
    }
  }
  return out;
}

async function processBook(bookId) {
  const input = convexRun("lemmas:getBookForLemmas", { bookId });
  if (!input || input.pages.length === 0) {
    console.log(`Skipping ${bookId}: no done pages`);
    return;
  }

  console.log(`\n=== ${input.title} (${input.language}, ${input.pages.length} pages) ===`);
  convexRun("lemmas:setBookLemmaStatus", { bookId, status: "processing" });

  const pageTexts = input.pages.map((p) => p.extractedText);
  const bookForms = collectBookForms(pageTexts);
  const formMap = new Map();

  for (const batch of chunk(bookForms.map((f) => f.form), CACHE_LOOKUP_CHUNK)) {
    const cached = convexRun("lemmas:getCachedFormsBatch", {
      language: input.language,
      forms: batch,
      lemmatizerVersion: LEMMATIZER_VERSION,
    });
    for (const entry of cached) formMap.set(entry.form, entry);
  }

  const cacheHits = formMap.size;
  const uncached = bookForms.filter((f) => !formMap.has(f.form));
  console.log(`  Forms: ${bookForms.length} distinct (${cacheHits} cache hits, ${uncached.length} to run in Pass 1)`);

  const newlyResolved = [];
  if (uncached.length > 0) {
    const batches = chunk(uncached, PASS1_BATCH_SIZE);
    await runPool(batches, concurrency, async (batch, idx) => {
      const t0 = Date.now();
      const entries = await runPass1Batch(input.language, batch);
      // Persist each completed batch to the language cache immediately so reruns resume cleanly
      convexRun("lemmas:saveLemmaFormsBatch", {
        language: input.language,
        model,
        lemmatizerVersion: LEMMATIZER_VERSION,
        entries,
      });
      for (const entry of entries) {
        formMap.set(entry.form, entry);
        newlyResolved.push(entry);
      }
      console.log(`  [Pass 1 ${idx + 1}/${batches.length}] ${entries.length} forms cached in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    });
  }

  const pass2Candidates = collectPass2Candidates(pageTexts, formMap);
  console.log(`  Pass 2: ${pass2Candidates.length} ambiguous / proper-collision occurrences`);
  const pass2Resolutions = [];
  if (pass2Candidates.length > 0) {
    const batches = chunk(pass2Candidates, PASS2_BATCH_SIZE);
    const batchResults = await runPool(batches, concurrency, async (batch, idx) => {
      const t0 = Date.now();
      const res = await runPass2Batch(input.language, batch);
      console.log(`  [Pass 2 ${idx + 1}/${batches.length}] ${res.length} occurrences in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return res;
    });
    for (const res of batchResults) pass2Resolutions.push(...res);
  }

  const overridesByPage = buildPageOverrides(pass2Candidates, pass2Resolutions);
  const disagreements = input.language === "en" ? englishDisagreements(newlyResolved).slice(0, 200) : [];

  const materialized = input.pages.map((p, pageIndex) => {
    const overrides = overridesByPage.get(pageIndex) ?? [];
    const data = buildPageLemmaData(p.extractedText, formMap, overrides);
    return { pageId: p.pageId, overrides, ...data };
  });

  convexRun("lemmas:saveBookLemmaResults", {
    bookId,
    language: input.language,
    model,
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

  const uniqueLemmas = new Set(materialized.flatMap((p) => p.wordLemmas)).size;
  const properCount = new Set(materialized.flatMap((p) => p.properForms)).size;
  const ocrCount = new Set(materialized.flatMap((p) => p.ocrErrorForms)).size;
  console.log(
    `  Saved! Seen: ${bookForms.length} forms -> ${uniqueLemmas} lemmas (${properCount} proper, ${ocrCount} OCR noise, ${disagreements.length} baseline disagreements)`
  );
}

async function main() {
  console.log(`Target: ${isProd ? "PRODUCTION" : "dev"} | model: ${model} | v${LEMMATIZER_VERSION}`);
  if (onlyBookId) {
    await processBook(onlyBookId);
    return;
  }
  const books = convexRun("lemmas:listBooksForLemmatization", { onlyStale: !forceAll });
  if (books.length === 0) {
    console.log("All eligible books are already up to date.");
    return;
  }
  console.log(`Found ${books.length} book(s) to lemmatize:`);
  for (const b of books) console.log(`  - ${b.bookId} (${b.language}, ${b.donePages}p): ${b.title}`);
  for (const b of books) {
    await processBook(b.bookId);
  }
}

await main();
