import { measuredMessage, outputText, type AiUsage, collectUsage } from "@/lib/ai-usage";
import { cleanGeneratedDescription } from "@/lib/description";
import { EBAY_MARKETPLACE_ID, isEbayAppConfigured } from "@/lib/ebay/config";
import { appToken } from "@/lib/ebay/taxonomy";
import { resolveModel } from "@/lib/models";
import { boundedFetch, withDeadline } from "@/lib/network";
import { getClient, jsonFormat, parseModelJson, reasoningParams } from "@/lib/openai";
import { REWRITE_PROMPT } from "@/lib/prompts";
import { rewriteInputs } from "@/lib/rewrite-inputs";
import { optimizeTitle } from "@/lib/titleOptimizer";
import type { CompsSummary, ListingResult } from "@/lib/types";

// Rewrites a listing's title and description with its comparable listings as
// references (the owner's "Rewrite with comps" button). Text only: the facts
// come from the listing the writer already grounded in the photos, and the
// references only teach wording, terminology and what buyers look for.

const DEFAULT_MODEL = "gpt-6-sol";
const EBAY_BROWSE_ITEM = "https://api.ebay.com/buy/browse/v1/item/";
// Titles cost nothing extra (the price check already has them); each
// description is one more Browse API call, so only the best matches get one.
const MAX_REFERENCE_TITLES = 10;
const MAX_REFERENCE_DESCRIPTIONS = 3;
const MAX_DESCRIPTION_CHARS = 1500;

const REWRITE_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    description: { type: "string" },
  },
  required: ["title", "description"],
  additionalProperties: false,
};

export interface ReferenceListing {
  title: string;
  price: number;
  description?: string;
}

export interface RewriteResult {
  title: string;
  description: string;
  references: number;
  usage: AiUsage[];
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

// eBay descriptions are seller HTML, often a whole store template. Keep the
// readable text only.
export function htmlToText(html: string, limit = MAX_DESCRIPTION_CHARS): string {
  const text = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : " ";
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  return `${space > limit * 0.8 ? cut.slice(0, space) : cut}…`;
}

// One comp's full description from the Browse API. Best effort: a failure
// just leaves that reference as a title.
async function fetchDescription(token: string, itemId: string): Promise<string | undefined> {
  try {
    const resp = await withDeadline(8_000, () =>
      boundedFetch(EBAY_BROWSE_ITEM + encodeURIComponent(itemId), {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "X-EBAY-C-MARKETPLACE-ID": EBAY_MARKETPLACE_ID,
        },
      }),
    );
    if (!resp.ok) return undefined;
    const data = (await resp.json().catch(() => null)) as {
      description?: string;
      shortDescription?: string;
    } | null;
    const text = htmlToText(data?.description || data?.shortDescription || "");
    return text || undefined;
  } catch {
    return undefined;
  }
}

export async function referenceListings(comps: CompsSummary): Promise<ReferenceListing[]> {
  // Sources come best match first (see searchComps).
  const sources = (comps.sources ?? []).slice(0, MAX_REFERENCE_TITLES);
  const refs: ReferenceListing[] = sources.map((s) => ({ title: s.title, price: s.price }));
  if (!refs.length || !isEbayAppConfigured()) return refs;
  let token: string;
  try {
    token = await appToken();
  } catch (e) {
    console.warn(`[rewrite] no eBay app token, using titles only: ${(e as Error).message}`);
    return refs;
  }
  const descriptions = await Promise.all(
    sources.slice(0, MAX_REFERENCE_DESCRIPTIONS).map((s) => fetchDescription(token, s.id)),
  );
  descriptions.forEach((d, i) => {
    if (d) refs[i].description = d;
  });
  return refs;
}

// The seller's per-listing instructions and locked values (the same ones the
// listing writer gets; see lib/listing-locks.ts describeLocks).
export interface SellerContext {
  instructions?: string;
  lockedFacts?: string;
}

export function buildRewriteInput(
  listing: ListingResult,
  refs: ReferenceListing[],
  seller: SellerContext = {},
): string {
  const references = refs
    .map((r, i) =>
      [
        `[${i + 1}] ${r.title} ($${r.price.toFixed(2)})`,
        r.description ? `Description: ${r.description}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n\n");
  const instructions = seller.instructions?.trim().slice(0, 2000);
  const locked = seller.lockedFacts?.trim().slice(0, 20_000);
  return [
    ...(instructions ? ["SELLER INSTRUCTIONS:", instructions, ""] : []),
    ...(locked ? ["LOCKED VALUES:", locked, ""] : []),
    "OUR LISTING:",
    JSON.stringify(rewriteInputs(listing), null, 2),
    "",
    "REFERENCE LISTINGS:",
    references,
  ].join("\n");
}

export async function rewriteListing(
  listing: ListingResult,
  comps: CompsSummary,
  model?: string,
  seller: SellerContext = {},
): Promise<RewriteResult> {
  const { result, usage } = await collectUsage(async () => {
    const refs = await referenceListings(comps);
    if (!refs.length) throw new Error("There are no comparable listings to learn from yet.");
    const chosen = resolveModel(model, DEFAULT_MODEL);
    const resp = await measuredMessage(
      "rewrite",
      getClient(),
      {
        model: chosen,
        ...reasoningParams(chosen, "medium", 2000),
        text: jsonFormat("rewrite", REWRITE_SCHEMA),
        instructions: REWRITE_PROMPT,
        input: [{ role: "user", content: buildRewriteInput(listing, refs, seller) }],
      },
      { timeout: 90_000, maxRetries: 1 },
    );
    const raw = parseModelJson<{ title?: unknown; description?: unknown }>(outputText(resp));
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    const description =
      typeof raw.description === "string" ? cleanGeneratedDescription(raw.description) : "";
    if (!title || !description) throw new Error("The rewrite came back empty. Try again.");
    // Same deterministic title pass the writer gets.
    return {
      title: optimizeTitle({ ...listing, title }),
      description,
      references: refs.length,
    };
  });
  return { ...result, usage };
}
