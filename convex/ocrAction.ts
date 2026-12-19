"use node";

import { v } from "convex/values";
import { internal } from "./_generated/api";
import { env, internalAction } from "./_generated/server";
import {
  detectEdgeBleedCutoffs,
  extractMainPageText,
  isInsideCutoffs,
  type VisionFullTextPage,
} from "./ocrBleed";
import { analyzeText, cleanOcrText, COUNTING_VERSION, countWords, normalizeLanguageCode } from "./textAnalysis";

// Subset of the Cloud Vision images:annotate response that we use
interface VisionResponse {
  responses: {
    textAnnotations?: {
      description?: string;
      boundingPoly?: { vertices?: { x?: number; y?: number }[] };
    }[];
    fullTextAnnotation?: {
      pages?: VisionFullTextPage[];
    };
  }[];
}

export const processPage = internalAction({
  args: {
    pageId: v.id("pages"),
    imageStorageId: v.id("_storage"),
    runningHeaders: v.array(v.string()),
    // The book's language from Book Tracker, '' when unknown (then Vision's detected language is used)
    bookLanguage: v.string(),
  },
  handler: async (ctx, args) => {
    await ctx.runMutation(internal.ocr.updatePageStatus, { id: args.pageId, status: "processing" });

    const image = await ctx.storage.get(args.imageStorageId);
    const base64Image = Buffer.from(await image!.arrayBuffer()).toString("base64");

    const visionResponse = await fetch(`https://vision.googleapis.com/v1/images:annotate?key=${env.GCP_VISION_API_KEY}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requests: [{ image: { content: base64Image }, features: [{ type: "DOCUMENT_TEXT_DETECTION" }] }],
      }),
    });

    if (!visionResponse.ok) {
      await ctx.runMutation(internal.ocr.updatePageStatus, {
        id: args.pageId,
        status: "error",
        error: `Vision API error: ${visionResponse.status} - ${await visionResponse.text()}`,
      });
      return;
    }

    const [response] = ((await visionResponse.json()) as VisionResponse).responses;
    // First annotation is the full text, the rest are individual words
    const [fullText, ...words] = response.textAnnotations ?? [];
    const allBoxes = words.map((word) => ({
      text: word.description ?? "",
      vertices: (word.boundingPoly?.vertices ?? []).map((vertex) => ({ x: vertex.x ?? 0, y: vertex.y ?? 0 })),
    }));
    const fullTextPage = response.fullTextAnnotation?.pages?.[0];
    const imageWidth =
      fullTextPage?.width ??
      allBoxes.reduce((max, b) => Math.max(max, ...b.vertices.map((v) => v.x + 1)), 0);
    const cutoffs = detectEdgeBleedCutoffs(allBoxes, imageWidth);
    const hasBleed = cutoffs.left !== null || cutoffs.right !== null;
    const rawText = hasBleed && fullTextPage ? extractMainPageText(fullTextPage, cutoffs) : (fullText?.description ?? "");
    const boundingBoxes = hasBleed ? allBoxes.filter((b) => isInsideCutoffs(b.vertices, cutoffs)) : allBoxes;

    const extractedText = cleanOcrText(rawText, args.runningHeaders);
    const wordCount = countWords(extractedText);
    // Most confident language on the page; a blank page has none
    const detected = fullTextPage?.property?.detectedLanguages?.[0]?.languageCode;
    const language = detected ? normalizeLanguageCode(detected) : "";

    await ctx.runMutation(internal.ocr.updatePageStatus, {
      id: args.pageId,
      status: "done",
      extractedText,
      wordCount,
      countingVersion: COUNTING_VERSION,
      language: language || undefined,
      boundingBoxes,
      readability: wordCount > 0 && (args.bookLanguage || language) === "en" ? analyzeText(extractedText) : undefined,
    });
  },
});
