import { cleanGeneratedDescription, stripCitationsDeep } from "@/lib/description";
import { acceptedPhotoFact, isEstimate } from "@/lib/photo-facts";
import { AI_LISTING_SCHEMA } from "@/lib/ai-schema";
import {
  parseListing,
  boundModelListing,
  imagesSchema,
  validationMessage,
} from "@/lib/validation";
import { collectUsage, currentUsage } from "@/lib/ai-usage";
import { measuredMessage, outputText } from "@/lib/ai-usage";
import { NextRequest, NextResponse } from "next/server";
import type OpenAI from "openai";
import {
  getClient,
  jsonFormat,
  parseModelJson,
  reasoningParams,
  OpenAIAuthError,
  openaiAuthError,
  openaiTransientStatus,
} from "@/lib/openai";
import { guardApiRequest, safeErrorResponse } from "@/lib/api-guard";
import {
  PROFILE_ROUTER_PROMPT,
  buildProfiledAnalysisPrompt,
  normalizeItemProfile,
} from "@/lib/prompts";
import { textBlock, toImageBlock, type ImageBlock } from "@/lib/images";
import { optimizeTitle } from "@/lib/titleOptimizer";
import { applyPriceMarkup, priceMarkupPercent } from "@/lib/pricing";
import { applyWriterConditionDefault } from "@/lib/listing-defaults";
import { cleanClaims, ensureUntestedNote } from "@/lib/listing-claims";
import { packageFromLabel, type RawPackageLabel } from "@/lib/shipping-defaults";
import { resolveModel } from "@/lib/models";
import type { AnalyzeRequestBody, ListingResult } from "@/lib/types";

const ANALYSIS_MODEL = "gpt-6-sol";
const ROUTER_MODEL = "gpt-6-luna";
const MAX_IMAGES = 24;

// Analysis takes 20-40s for a multi-photo item on a good day — and far longer
// when the API is slow. Stop starting work once the budget is spent, so a slow
// run fails with an error we control and a working Retry.
const ANALYZE_TIME_BUDGET_MS = 250_000;
// Per-call caps: the SDK's default timeout is 10 MINUTES, so without these one
// stalled call would eat the whole function budget. SDK-internal retries stay
// off — the loops below are the single retry layer.
const ROUTER_TIMEOUT_MS = 20_000;
const ANALYSIS_CALL_TIMEOUT_MS = 150_000;
// OpenAI's hosted web search lets the writer look up a visible model or part
// number (maker, uses, compatibility). Each search is billed per call, so cap
// how many one analysis may run.
const ANALYSIS_TOOLS: OpenAI.Responses.Tool[] = [
  { type: "web_search", search_context_size: "low" },
];
const MAX_WEB_SEARCHES = 3;
// Don't bother starting a call with less budget than this left.
const MIN_CALL_MS = 5_000;

// The seller's input for this listing goes in the user message, after the
// photos: the system prompt stays identical per profile, so it stays cached.
function sellerContext(body: AnalyzeRequestBody): string {
  const parts: string[] = [];
  const instructions = body.sellerInstructions?.trim().slice(0, 2000);
  if (instructions)
    parts.push(
      `Instructions from the seller for this listing. They come from the seller, not from the photos: follow them, and treat facts the seller states as verified. You are writing as the seller, so state these facts directly in the first person or as plain statements, never as "the seller reports" or "the seller confirms".\n<seller_instructions>\n${instructions}\n</seller_instructions>`,
    );
  const locked = body.lockedFacts?.trim().slice(0, 20_000);
  if (locked)
    parts.push(
      `Values the seller confirmed and locked. They are kept exactly as given whatever you return; treat them as facts and keep the title, description and specifics consistent with them.\n${locked}`,
    );
  return parts.length ? parts.join("\n\n") + "\n\n" : "";
}

function toImageBlocks(images: AnalyzeRequestBody["images"]): ImageBlock[] {
  const blocks: ImageBlock[] = [];
  for (const img of images.slice(0, MAX_IMAGES)) {
    const block = toImageBlock(img);
    if (block) blocks.push(block);
  }
  return blocks;
}

// Mirrors route_item_profile(): honor a forced profile, else ask the model.
// Falls back to hard_goods when the router can't run (error or budget spent) —
// same fallback the catch below has always used.
async function routeProfile(
  client: OpenAI,
  imageBlocks: ImageBlock[],
  requested: string,
  routerModel: string,
  deadline: number,
): Promise<string> {
  const forced = normalizeItemProfile(requested);
  if (forced !== "auto") return forced;

  const remaining = deadline - Date.now();
  if (remaining < MIN_CALL_MS) return "hard_goods";

  try {
    const resp = await measuredMessage(
      "routing",
      client,
      {
        model: routerModel,
        ...reasoningParams(routerModel, "none", 300),
        input: [
          {
            role: "user",
            content: [...imageBlocks, textBlock(PROFILE_ROUTER_PROMPT)],
          },
        ],
      },
      { timeout: Math.min(ROUTER_TIMEOUT_MS, remaining), maxRetries: 0 },
    );
    const text = outputText(resp);
    const data = parseModelJson<{ profile?: string }>(text);
    const routed = normalizeItemProfile(data?.profile ?? "auto");
    return routed !== "auto" ? routed : "hard_goods";
  } catch (e) {
    // Auth/billing failures must surface, not silently fall back to a profile.
    const fatal = openaiAuthError(e);
    if (fatal) throw fatal;
    return "hard_goods";
  }
}

async function handle(input: unknown) {
  let body: AnalyzeRequestBody;
  try {
    body = input as AnalyzeRequestBody;
    imagesSchema.parse(body.images);
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid request body." },
      { status: 400 },
    );
  }

  // Validate client-supplied models against the server allowlist; fall back to
  // the trusted default on anything unknown (prevents billing an arbitrary or
  // premium model to the owner's key).
  const analysisModel = resolveModel(body.analysisModel, ANALYSIS_MODEL);
  const routerModel = resolveModel(body.routerModel, ROUTER_MODEL);

  if (!Array.isArray(body.images) || body.images.length === 0) {
    return NextResponse.json(
      { ok: false, error: "Please add at least one photo." },
      { status: 400 },
    );
  }

  const imageBlocks = toImageBlocks(body.images);
  if (imageBlocks.length === 0) {
    return NextResponse.json(
      { ok: false, error: "No readable photos found. Use JPG, PNG, or WebP." },
      { status: 400 },
    );
  }

  let client: OpenAI;
  try {
    client = getClient();
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: (e as Error).message },
      { status: 500 },
    );
  }

  try {
    const deadline = Date.now() + ANALYZE_TIME_BUDGET_MS;
    const profile = await routeProfile(
      client,
      imageBlocks,
      body.profile,
      routerModel,
      deadline,
    );
    const systemPrompt = buildProfiledAnalysisPrompt(profile);

    // Retry up to 3 times, mirroring the Python analyze_photos() loop — but
    // never start an attempt the time budget can't cover.
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining < MIN_CALL_MS) {
        lastErr =
          lastErr ??
          new Error("Analysis ran out of time — the API is slow right now.");
        break;
      }
      try {
        const resp = await measuredMessage(
          "analysis",
          client,
          {
            model: analysisModel,
            ...reasoningParams(analysisModel, "medium", 5000),
            text: jsonFormat("listing", AI_LISTING_SCHEMA),
            // System prompt is large and identical across requests for the same
            // profile — OpenAI caches the prefix automatically; the key keeps
            // same-profile requests routed to the same cache.
            instructions: systemPrompt,
            prompt_cache_key: `analysis-${profile}`,
            tools: ANALYSIS_TOOLS,
            // A documented API field the pinned SDK's types predate.
            ...({ max_tool_calls: MAX_WEB_SEARCHES } as object),
            input: [
              {
                role: "user",
                content: [
                  ...imageBlocks,
                  textBlock(
                    sellerContext(body) +
                      "Analyze these photos and return the listing JSON now.",
                  ),
                ],
              },
            ],
          },
          {
            timeout: Math.min(ANALYSIS_CALL_TIMEOUT_MS, remaining),
            maxRetries: 0,
          },
        );
        const raw = stripCitationsDeep(
          parseModelJson<Record<string, unknown>>(outputText(resp)),
        );
        const specifics = Array.isArray(raw.specifics) ? raw.specifics : [];
        const supported = specifics.filter((s) =>
          acceptedPhotoFact(s, imageBlocks.length),
        );
        const listing = parseListing(boundModelListing({
          ...raw,
          review_flags: Array.isArray(raw.review_flags)
            ? raw.review_flags
                .filter((f): f is string => typeof f === "string" && !!f.trim())
                .slice(0, 10)
                .map((f) => f.trim().slice(0, 500))
            : [],
          claims: cleanClaims(raw.claims),
          item_specifics: Object.fromEntries(
            supported.map((s: any) => [s.name, s.value]),
          ),
        }));
        listing.description = cleanGeneratedDescription(listing.description);
        applyWriterConditionDefault(listing);
        // Locked values are seller-confirmed too (a locked "Tested and works").
        ensureUntestedNote(
          listing,
          [body.sellerInstructions, body.lockedFacts].filter(Boolean).join("\n"),
        );
        listing.package = packageFromLabel(
          raw.package_label as RawPackageLabel | undefined,
          imageBlocks.length,
        );
        listing.item_profile = profile;
        listing.evidence = Object.fromEntries(
          supported.map((s: any) => [s.name, s.photoIndices]),
        );
        listing.estimates = Object.fromEntries(
          supported.filter(isEstimate).map((s) => [s.name, s.confidence ?? 0]),
        );
        // Deterministic title cleanup happens HERE, before the seller reviews —
        // the title on the card is exactly the title that publishes.
        listing.title = optimizeTitle(listing);
        // Same principle for the optional storewide markup: applied pre-review,
        // so the price on the card is exactly the price that publishes.
        listing.suggested_price = applyPriceMarkup(
          listing.suggested_price,
          priceMarkupPercent(),
        );
        return NextResponse.json({ ok: true, listing, usage: currentUsage() });
      } catch (err) {
        const fatal = openaiAuthError(err);
        if (fatal) throw fatal; // auth/billing won't fix itself on retry
        lastErr = err;
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
        }
      }
    }
    throw lastErr;
  } catch (e) {
    if (e instanceof OpenAIAuthError) {
      console.error("[analyze] auth/billing failure:", e.message);
      return NextResponse.json(
        { ok: false, error: e.message },
        { status: e.status },
      );
    }
    // A rate limit, a 5xx, or a dropped/timed-out connection is worth
    // retrying — surface it distinctly so the caller (the job queue) retries
    // later instead of spending one of the item's few counted attempts.
    const transient = openaiTransientStatus(e);
    if (transient) {
      console.error(`[analyze] transient OpenAI failure (${transient}):`, e);
      return NextResponse.json(
        {
          ok: false,
          error: "OpenAI is temporarily unavailable — please try again shortly.",
        },
        { status: transient },
      );
    }
    return safeErrorResponse(
      "analyze",
      e,
      "Something went wrong analyzing photos — please try again.",
    );
  }
}

export async function analyzePhotos(input: unknown) {
  return (await collectUsage(() => handle(input))).result;
}
