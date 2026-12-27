import { ebayImport } from "@/lib/ebay/import";
import type { AiUsage } from "@/lib/ai-usage";
import { getAccessToken } from "@/lib/ebay/session";
import {
  publishListing,
  liveRecord,
  uploadPhotos,
  type PublishInput,
  type PublishResult,
} from "@/lib/ebay/publish";
import type { WireImage } from "@/lib/images";
import { getClient, openaiAuthError } from "@/lib/openai";
import { reviewListing } from "@/lib/services/listing-review";
import { analyzePhotos } from "@/lib/services/analyze";
import { prepareListing } from "@/lib/services/prepare";
import { researchListing } from "@/lib/services/research";
import { searchSoldComps } from "@/lib/services/sold-comps";
import { rewriteListing, type RewriteResult } from "@/lib/services/rewrite";
import {
  SortUnavailableError,
  sortPhotos,
  type SortResult,
} from "@/lib/sortPipeline";
import type { CompsSummary, ListingResult, PreparedCategory, SoldCompsSummary } from "@/lib/types";
import { fakeProvidersEnabled } from "./fake-gate";
import { PauseQueueError, RetryLaterError, StaleJobError } from "./queue";

// The boundary between job handlers and the outside world (OpenAI, eBay).
// Handlers call getProviders() and never import the services directly, so the
// end-to-end and browser tests can swap in fakes. The real providers wrap the
// existing services and turn their failures into queue errors: account-level
// OpenAI problems pause the queue, rate limits and outages retry later, and
// anything else counts as a failed attempt.

// Seller input for the listing writer, sent along with its normal prompt.
export interface WriterContext {
  instructions?: string;
  lockedFacts?: string;
}

export interface AnalyzeResult {
  listing: ListingResult;
  usage: AiUsage[];
}
export interface PrepareResult {
  ok: true;
  listing: ListingResult;
  preparation: PreparedCategory;
  usage: AiUsage[];
}
export interface PrepareFailure {
  ok: false;
  error: string;
  usage: AiUsage[];
}
export interface Providers {
  ebayImport: typeof ebayImport;
  liveRecord: typeof liveRecord;
  review: typeof reviewListing;
  sortPhotos(images: WireImage[], model?: string): Promise<SortResult>;
  analyze(
    images: WireImage[],
    models: { analysisModel?: string; routerModel?: string },
    context?: WriterContext,
  ): Promise<AnalyzeResult>;
  prepare(
    listing: ListingResult,
    images: WireImage[],
  ): Promise<PrepareResult | PrepareFailure>;
  comps(listing: ListingResult, excludeListingId?: string): Promise<CompsSummary | null>;
  // One SoldComps search, only on the owner's request; failures are
  // SoldCompsError with a message for the owner, never retried.
  soldComps(listing: ListingResult, excludeListingId?: string): Promise<SoldCompsSummary>;
  rewrite(
    listing: ListingResult,
    comps: CompsSummary,
    model?: string,
    context?: WriterContext,
  ): Promise<RewriteResult>;
  ebayAccessToken(): Promise<string | null>;
  uploadPhotos(
    token: string,
    images: WireImage[],
    sku: string,
    offset: number,
  ): Promise<string[]>;
  publish(token: string, input: PublishInput): Promise<PublishResult>;
}

// ── Error translation ────────────────────────────────────────────────────────

const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);
const NETWORK_NAMES = new Set([
  "APIConnectionError",
  "APIConnectionTimeoutError",
  "AbortError",
  "TimeoutError",
]);

function field(e: unknown, key: string): unknown {
  return e && typeof e === "object" ? (e as Record<string, unknown>)[key] : undefined;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function isTransientStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function isNetworkError(e: unknown): boolean {
  for (let cur: unknown = e, depth = 0; cur && depth < 3; cur = field(cur, "cause"), depth++) {
    const code = field(cur, "code");
    const name = field(cur, "name");
    if (typeof code === "string" && NETWORK_CODES.has(code)) return true;
    if (typeof name === "string" && NETWORK_NAMES.has(name)) return true;
    // Node's fetch reports every connection failure as this TypeError.
    if (cur instanceof TypeError && /fetch failed/i.test(cur.message)) return true;
  }
  return false;
}

// Rate limits, 5xx and dropped connections from any service.
function transientError(e: unknown): RetryLaterError | null {
  if (e instanceof RetryLaterError) return e;
  const status = Number(field(e, "status"));
  if (Number.isFinite(status) && isTransientStatus(status))
    return new RetryLaterError(messageOf(e));
  if (isNetworkError(e)) return new RetryLaterError(messageOf(e));
  return null;
}

// For calls that reach OpenAI: account-level failures pause the queue. Run
// this only on OpenAI errors — its billing check matches words like "payment",
// which eBay errors can contain too.
export function translateOpenAIError(e: unknown): unknown {
  if (e instanceof PauseQueueError || e instanceof StaleJobError) return e;
  const auth = openaiAuthError(e);
  if (auth) return new PauseQueueError(auth.message);
  if (e instanceof SortUnavailableError) return new RetryLaterError(e.message);
  return transientError(e) ?? e;
}

// For eBay calls: rate limits, 5xx, system error 25001 and network failures retry.
export function translateEbayError(e: unknown): unknown {
  if (e instanceof PauseQueueError || e instanceof StaleJobError) return e;
  const ids = field(e, "ebayErrorIds");
  if (Array.isArray(ids) && ids.includes(25001))
    return new RetryLaterError(messageOf(e));
  return transientError(e) ?? e;
}

// A missing OPENAI_API_KEY fails every OpenAI job the same way — pause instead
// of burning each item's attempts.
function openaiClient() {
  try {
    return getClient();
  } catch (e) {
    throw new PauseQueueError(messageOf(e));
  }
}

// The services answer with HTTP responses (they used to back API routes).
// Upstream OpenAI 5xx are normalized to 503 by analyzePhotos. A service
// 500 instead represents a local/validation failure and must stay counted.
function responseError(status: number, message: string): Error {
  if (status === 401 || status === 402 || status === 403)
    return new PauseQueueError(message);
  if (status === 429 || status === 502 || status === 503 || status === 504)
    return new RetryLaterError(message);
  return new Error(message);
}

// The writer and preparation services validate their images with the limits
// the browser flow had (lib/validation.ts imagesSchema: at most 24 images,
// each under 2.8 MB and all together under 3.8 MB of base64). Server-made
// 1024 px copies can add up past that on a big item, so send the photos in
// order until the budget is used, rather than failing the whole request.
const MAX_REQUEST_IMAGES = 24;
const MAX_IMAGE_CHARS = 2_800_000;
const MAX_TOTAL_CHARS = 3_700_000;

export function fitImageBudget(images: WireImage[]): WireImage[] {
  const out: WireImage[] = [];
  let total = 0;
  for (const img of images) {
    if (out.length >= MAX_REQUEST_IMAGES) break;
    if (img.data.length > MAX_IMAGE_CHARS) continue;
    if (total + img.data.length > MAX_TOTAL_CHARS) break;
    out.push(img);
    total += img.data.length;
  }
  return out;
}

// ── Real providers ───────────────────────────────────────────────────────────

export const realProviders: Providers = {
  ebayImport,
  review: reviewListing,
  async sortPhotos(images, model) {
    const client = openaiClient();
    try {
      return await sortPhotos(client, images, model);
    } catch (e) {
      throw translateOpenAIError(e);
    }
  },

  async analyze(images, models, context) {
    openaiClient();
    let res: Response;
    try {
      res = await analyzePhotos({
        images: fitImageBudget(images),
        profile: "auto",
        analysisModel: models.analysisModel,
        routerModel: models.routerModel,
        ...(context?.instructions ? { sellerInstructions: context.instructions } : {}),
        ...(context?.lockedFacts ? { lockedFacts: context.lockedFacts } : {}),
      });
    } catch (e) {
      throw translateOpenAIError(e);
    }
    const body = (await res.json()) as {
      ok?: boolean;
      listing?: ListingResult;
      usage?: AiUsage[];
      error?: string;
    };
    if (res.ok && body.ok && body.listing)
      return { listing: body.listing, usage: body.usage ?? [] };
    throw responseError(res.status, body.error || `Writing the listing failed (${res.status}).`);
  },

  async prepare(listing, images) {
    let res: Response;
    try {
      res = await prepareListing({
        listing,
        images: fitImageBudget(images),
        enrich: true,
      });
    } catch (e) {
      throw translateOpenAIError(e);
    }
    const body = (await res.json()) as {
      ok?: boolean;
      listing?: ListingResult;
      preparation?: PreparedCategory;
      usage?: AiUsage[];
      error?: string;
    };
    const usage = body.usage ?? [];
    if (res.ok && body.ok && body.listing && body.preparation)
      return { ok: true, listing: body.listing, preparation: body.preparation, usage };
    // 422 is the service's "could not prepare" answer: a result for the item,
    // not a job failure.
    if (res.status === 422)
      return { ok: false, error: body.error || "Preparation failed.", usage };
    throw responseError(res.status, body.error || `Preparation failed (${res.status}).`);
  },

  async comps(listing, excludeListingId) {
    const res = await researchListing({ listing }, excludeListingId);
    const body = (await res.json()) as { ok?: boolean; comps?: CompsSummary };
    return body.ok && body.comps ? body.comps : null;
  },

  soldComps: (listing, excludeListingId) => searchSoldComps(listing, new Date(), excludeListingId),

  // Called from a request, not a job: errors reach the route as they are.
  async rewrite(listing, comps, model, context) {
    openaiClient();
    return rewriteListing(listing, comps, model, context);
  },

  async ebayAccessToken() {
    try {
      return await getAccessToken();
    } catch (e) {
      throw translateEbayError(e);
    }
  },

  async uploadPhotos(token, images, sku, offset) {
    try {
      return await uploadPhotos(token, images, sku, offset);
    } catch (e) {
      throw translateEbayError(e);
    }
  },

  liveRecord,
  async publish(token, input) {
    try {
      return await publishListing(token, input);
    } catch (e) {
      throw translateEbayError(e);
    }
  },
};

// ── Selection ────────────────────────────────────────────────────────────────

let testOverride: Providers | null = null;
// On globalThis because Next.js loads this module more than once (one copy
// for instrumentation and the worker, others for route handlers), and a route
// that calls a provider (rewrite) must see the fakes instrumentation registered.
const FAKES = Symbol.for("lister.fakeProviders");
type FakesHolder = { [FAKES]?: Providers | null };

// Called by instrumentation.ts with lib/server/fake-providers.ts, only when
// fakeProvidersEnabled() (it reads NODE_ENV at runtime; see fake-gate.ts).
// Keeping the import there means this module never references the fakes, and
// production code cannot load them by accident.
export function registerFakeProviders(p: Providers): void {
  if (!fakeProvidersEnabled())
    throw new Error("Fake providers need NODE_ENV=test and LISTER_FAKE_PROVIDERS=1.");
  (globalThis as FakesHolder)[FAKES] = p;
}

export function getProviders(): Providers {
  if (testOverride) return testOverride;
  if (fakeProvidersEnabled()) {
    const registeredFakes = (globalThis as FakesHolder)[FAKES];
    if (!registeredFakes)
      throw new Error("LISTER_FAKE_PROVIDERS=1 but no fake providers were registered.");
    return registeredFakes;
  }
  return realProviders;
}

export function setProvidersForTest(p: Providers | null): void {
  if (process.env.NODE_ENV !== "test")
    throw new Error("setProvidersForTest is only for tests.");
  testOverride = p;
}
