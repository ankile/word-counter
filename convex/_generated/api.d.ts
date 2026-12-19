/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as auth from "../auth.js";
import type * as books from "../books.js";
import type * as compare from "../compare.js";
import type * as difficulty from "../difficulty.js";
import type * as lemmaCore from "../lemmaCore.js";
import type * as lemmas from "../lemmas.js";
import type * as lemmasAction from "../lemmasAction.js";
import type * as migrations from "../migrations.js";
import type * as ocr from "../ocr.js";
import type * as ocrAction from "../ocrAction.js";
import type * as ocrBleed from "../ocrBleed.js";
import type * as pages from "../pages.js";
import type * as publish from "../publish.js";
import type * as sampling from "../sampling.js";
import type * as stats from "../stats.js";
import type * as testing from "../testing.js";
import type * as textAnalysis from "../textAnalysis.js";
import type * as validators from "../validators.js";
import type * as vocabulary from "../vocabulary.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  auth: typeof auth;
  books: typeof books;
  compare: typeof compare;
  difficulty: typeof difficulty;
  lemmaCore: typeof lemmaCore;
  lemmas: typeof lemmas;
  lemmasAction: typeof lemmasAction;
  migrations: typeof migrations;
  ocr: typeof ocr;
  ocrAction: typeof ocrAction;
  ocrBleed: typeof ocrBleed;
  pages: typeof pages;
  publish: typeof publish;
  sampling: typeof sampling;
  stats: typeof stats;
  testing: typeof testing;
  textAnalysis: typeof textAnalysis;
  validators: typeof validators;
  vocabulary: typeof vocabulary;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
