import { defineApp } from "convex/server";
import { v } from "convex/values";

const app = defineApp({
  env: {
    // Google Cloud Vision API key for OCR
    GCP_VISION_API_KEY: v.string(),
    // Anthropic API key for automatic cloud lemmatization (optional in dev/e2e)
    ANTHROPIC_API_KEY: v.optional(v.string()),
  },
});

export default app;
