import {
  acceptComps,
  buildCompQuery,
  compStats,
  isNewGrade,
  titleMatches,
  type CompCandidate,
} from "@/lib/ebay/comps";
import { EBAY_CURRENCY, EBAY_MARKETPLACE_ID, EBAY_SITE } from "@/lib/ebay/config";
import { applyPriceMarkup, priceMarkupPercent } from "@/lib/pricing";
import type {
  ListingResult,
  SoldCompSource,
  SoldCompsSummary,
  SoldCompsUsage,
} from "@/lib/types";

// Sold-price research through SoldComps (https://sold-comps.com), which reads
// eBay's sold search results; eBay's own sold-data API is restricted.
//
// The account's free plan allows 100 searches a month, so this runs only when
// the owner clicks, makes exactly one request (page 1, up to 40 sales), and
// never retries. The results go through the same identity and quality checks
// as the active price check (lib/ebay/comps.ts).

const SOLDCOMPS_SCRAPE = "https://api.sold-comps.com/v1/scrape";
export const SOLD_COMPS_DAYS = 90;
// Page 1 of sold results holds at most 40 listings; more pages cost more searches.
const SOLD_COMPS_COUNT = 40;
// A live eBay scrape can take a while; failed requests don't count against the quota.
const SOLD_COMPS_TIMEOUT_MS = 60_000;
// Listings the bad-title filter throws away anyway (lots, parts, fakes),
// excluded in the search so they don't take up the 40 places.
const EXCLUDED_WORDS = ["lot", "bundle", "parts", "broken", "repro", "replica"];

// A key, and a marketplace SoldComps covers.
export function soldCompsConfigured(): boolean {
  return Boolean(process.env.SOLDCOMPS_API_KEY?.trim() && EBAY_SITE);
}

// A failed check, with a message for the owner. `status` is what our route answers.
export class SoldCompsError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = "SoldCompsError";
  }
}

interface SoldItem {
  itemId?: string | number;
  url?: string;
  title?: string | null;
  conditionId?: number | null;
  buyingFormat?: string | null;
  bestOfferAccepted?: boolean;
  bidCount?: number | null;
  endedAt?: string | null;
  soldPrice?: string | number | null;
  soldCurrency?: string | null;
  shippingPrice?: string | number | null;
  shippingCurrency?: string | null;
  shippingType?: string | null;
  epid?: string | null;
  fullResThumbnailUrl?: string | null;
}

type SoldCandidate = CompCandidate & Omit<SoldCompSource, keyof CompCandidate | "condition" | "total">;

// SoldComps sends prices as strings ("899.99").
function money(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || !value.trim()) return NaN;
  return Number(value.replace(/,/g, ""));
}

function soldShipping(it: SoldItem): number | undefined {
  if (it.shippingType === "free") return 0;
  if (it.shippingType !== "paid") return undefined; // pickup or unknown
  if (it.shippingCurrency && it.shippingCurrency !== EBAY_CURRENCY) return undefined;
  const shipping = money(it.shippingPrice);
  return Number.isFinite(shipping) && shipping >= 0 ? shipping : undefined;
}

// The search keyword: the active check's query with the excluded words as
// minus-words (except any the item itself is described with).
export function soldCompsKeyword(query: string): string {
  const words = new Set(query.toLowerCase().split(/[^a-z0-9]+/));
  return [query, ...EXCLUDED_WORDS.filter((w) => !words.has(w)).map((w) => `-${w}`)].join(" ");
}

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function readUsage(headers: Headers): SoldCompsUsage | undefined {
  const used = Number(headers.get("x-usage-used"));
  const limit = Number(headers.get("x-usage-limit"));
  if (!headers.has("x-usage-used") || !headers.has("x-usage-limit")) return undefined;
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) return undefined;
  const resetAt = headers.get("x-usage-reset") || undefined;
  return { used, limit, ...(resetAt ? { resetAt } : {}) };
}

function resetDay(value: unknown): string {
  const date = new Date(String(value ?? ""));
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

async function failure(res: Response): Promise<SoldCompsError> {
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const detail = typeof body?.error === "string" ? body.error : "";
  console.warn(`[sold-comps] search failed (${res.status}${body?.code ? ` ${String(body.code)}` : ""})`);
  if (res.status === 401 || res.status === 403)
    return new SoldCompsError("SoldComps rejected the API key. Check SOLDCOMPS_API_KEY.", 502);
  if (res.status === 429 && body?.code === "quota_exceeded") {
    const reset = resetDay(body.reset_at);
    return new SoldCompsError(`SoldComps monthly limit reached${reset ? ` (resets ${reset})` : ""}.`, 429);
  }
  if (res.status === 429 || res.status >= 500)
    return new SoldCompsError("SoldComps is busy, try again shortly.", 503);
  return new SoldCompsError(
    `SoldComps couldn't run this search${detail ? `: ${detail}` : ` (${res.status})`}.`,
    502,
  );
}

export async function searchSoldComps(
  listing: ListingResult,
  now = new Date(),
  excludeListingId?: string,
): Promise<SoldCompsSummary> {
  const key = process.env.SOLDCOMPS_API_KEY?.trim();
  if (!key) throw new SoldCompsError("Sold prices aren't set up (SOLDCOMPS_API_KEY).", 503);
  if (!EBAY_SITE)
    throw new SoldCompsError(`SoldComps doesn't cover this eBay marketplace (${EBAY_MARKETPLACE_ID}).`, 503);
  const query = buildCompQuery(listing);
  if (!query) throw new SoldCompsError("This listing has nothing to search for yet.", 400);
  const wantNew = isNewGrade(listing.ebay_condition || listing.condition);
  const params = new URLSearchParams({
    keyword: soldCompsKeyword(query),
    count: String(SOLD_COMPS_COUNT),
    ebaySite: EBAY_SITE,
    sold: "true",
    soldAfter: isoDay(new Date(now.getTime() - SOLD_COMPS_DAYS * 86_400_000)),
    itemCondition: wantNew ? "new" : "used",
    // Best-offer detection needs the completed-listing view.
    includeCompleteListing: "true",
    // Looking up accepted offers costs an extra search per match.
    hydrateBoa: "false",
  });
  if (listing.category_id) params.set("categoryId", listing.category_id);

  let res: Response;
  try {
    res = await fetch(`${SOLDCOMPS_SCRAPE}?${params}`, {
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: "application/json",
        // Stop at the plan's monthly limit instead of spending purchased credits.
        "X-Credit-Source": "subscription-only",
      },
      signal: AbortSignal.timeout(SOLD_COMPS_TIMEOUT_MS),
    });
  } catch (e) {
    console.warn(`[sold-comps] request failed: ${(e as Error).name}`);
    throw new SoldCompsError("SoldComps is busy, try again shortly.", 503);
  }
  if (!res.ok) throw await failure(res);
  const data = (await res.json().catch(() => null)) as { items?: SoldItem[] } | null;
  if (!data || !Array.isArray(data.items))
    throw new SoldCompsError("SoldComps sent an answer this app can't read.", 502);

  const candidates: SoldCandidate[] = [];
  for (const it of data.items) {
    const title = String(it.title ?? "");
    if (!it.itemId || !it.url || !title) continue;
    // Sold prices must be in the listing's currency; one without a currency can't be compared.
    if (it.soldCurrency !== EBAY_CURRENCY) continue;
    if (!titleMatches(listing, title, false)) continue;
    candidates.push({
      id: String(it.itemId),
      title,
      url: it.url,
      price: money(it.soldPrice),
      currency: it.soldCurrency,
      shipping: soldShipping(it),
      conditionId: it.conditionId ? String(it.conditionId) : undefined,
      soldDate: it.endedAt ?? undefined,
      bestOffer: it.bestOfferAccepted === true,
      auction:
        it.buyingFormat === "auction" ||
        (it.buyingFormat === "auctionWithBIN" && Number(it.bidCount) > 0),
      epid: it.epid ?? undefined,
      imageUrl: it.fullResThumbnailUrl ?? undefined,
    });
  }
  const sources: SoldCompSource[] = acceptComps(listing, candidates, excludeListingId).map((c) => ({
    id: c.id,
    title: c.title,
    url: c.url,
    price: c.price,
    shipping: c.shipping,
    total: c.shipping === undefined ? undefined : c.price + c.shipping,
    condition: c.conditionId || "unknown",
    soldDate: c.soldDate,
    bestOffer: c.bestOffer,
    auction: c.auction,
    epid: c.epid,
    imageUrl: c.imageUrl,
  }));
  // A best-offer sale's price is only the asking price; the accepted amount is never shown.
  const prices = sources
    .filter((s) => !s.bestOffer && s.total !== undefined)
    .map((s) => s.total!);
  const stats = compStats(prices);
  const markup = priceMarkupPercent();
  const bestOffers = sources.filter((s) => s.bestOffer).length;
  const usage = readUsage(res.headers);
  return {
    ok: stats.count > 0,
    query,
    checkedAt: now.toISOString(),
    days: SOLD_COMPS_DAYS,
    ...stats,
    // Title matching can't prove identity the way a GTIN search does.
    confidence: Math.min(stats.confidence, 0.6),
    basis:
      stats.count > 0
        ? `${stats.count} ${wantNew ? "new" : "pre-owned"} sales in the last ${SOLD_COMPS_DAYS} days matching “${query}” (item + known shipping${bestOffers ? `; ${bestOffers} best-offer sale${bestOffers === 1 ? "" : "s"} left out` : ""}; verify each match)`
        : "",
    ...(markup > 0 && stats.median !== undefined && stats.median > 0
      ? { listPrice: applyPriceMarkup(stats.median, markup) }
      : {}),
    sources,
    ...(usage ? { usage } : {}),
  };
}
