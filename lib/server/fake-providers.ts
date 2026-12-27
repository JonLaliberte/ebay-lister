import { fakeImport } from "./fake-import";
import { EBAY_CURRENCY, EBAY_MARKETPLACE_ID } from "@/lib/ebay/config";
import { descriptionToHtml } from "@/lib/description";
import { reportUsage, type AiUsage } from "@/lib/ai-usage";
import type { PublishInput, PublishResult } from "@/lib/ebay/publish";
import type { WireImage } from "@/lib/images";
import { signReview } from "@/lib/review";
import type { SortResult } from "@/lib/sortPipeline";
import type { CompsSummary, ListingResult, PreparedCategory, SoldCompsSummary } from "@/lib/types";
import type { RewriteResult } from "@/lib/services/rewrite";
import type { AnalyzeResult, PrepareResult, Providers } from "./providers";
import { compStats } from "@/lib/ebay/comps";

// Deterministic stand-ins for OpenAI and eBay, used by tests/pipeline.test.ts
// (installed with setProvidersForTest) and the Playwright suite (installed by
// instrumentation.ts when fakeProvidersEnabled()). Nothing here touches the
// network.

export const FAKE_CATEGORY_ID = "625";
export const FAKE_CONDITION = "USED_EXCELLENT";
// verifyReview accepts receipts up to 24 h ahead; stay just under that.
const REVIEW_TTL_MS = 23 * 3600_000;

export interface FakePublishCall {
  token: string;
  input: PublishInput;
  result: PublishResult;
}

// Every publish call, in order, so tests can check what would have reached eBay.
export const fakePublishCalls: FakePublishCall[] = [];
// SKUs "live on eBay", for the already-listed check on a repeat publish.
const published = new Map<string, { listingId: string; offerId: string }>();

export const fakeRecords = new Map<string, Record<string, unknown>>();

function importFixtures() {
  const fixtures = fakeImport(fakeRecords);
  fixtures.listings[0].ListingDetails = { StartTime: "2020-01-01T00:00:00Z" };
  fixtures.listings[0].SellingStatus.CurrentPrice = "50.00";
  fixtures.listings.push({ ...fixtures.listings[0], ItemID: "220000000099", Title: "Blue vase" });
  return fixtures;
}
let imports = importFixtures();
export function resetFakeProviders(): void {
  fakePublishCalls.length = 0;
  published.clear();
  fakeRecords.clear();
  imports = importFixtures();
}

function usage(stage: string, model: string | undefined): AiUsage[] {
  const rows: AiUsage[] = [
    { stage, model: model || "fake-model", input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ms: 0, ok: true },
  ];
  // Real calls reach the ledger through measuredMessage; the fakes never call
  // OpenAI, so they report here and the browser tests see calls counted.
  rows.forEach(reportUsage);
  return rows;
}

const skuNumber = (sku: string) => Number(sku.replace(/\D/g, "")) || 0;

export const fakeProviders: Providers = {
  ebayImport: () => imports.api,
  async review(_item, _images, model) {
    return { problems: [], usage: usage("review", model) };
  },
  // One item per two photos, in upload order: [0,1] → item-1, [2,3] → item-2.
  async sortPhotos(images: WireImage[]): Promise<SortResult> {
    const groups: SortResult["groups"] = [];
    for (let i = 0; i < images.length; i += 2)
      groups.push({
        name: `item-${groups.length + 1}`,
        photoIndices: i + 1 < images.length ? [i, i + 1] : [i],
      });
    return { groups, orphanIndices: [] };
  },

  async analyze(images: WireImage[], models: { analysisModel?: string; routerModel?: string }): Promise<AnalyzeResult> {
    const listing: ListingResult = {
      title: "Canon AE-1 35mm Film Camera Body",
      description: `Canon AE-1 35mm film camera body, shown in ${images.length} photo(s). Light wear on the top plate.`,
      brand: "Canon",
      item_type: "Film Camera",
      condition: "GOOD",
      category_hint: "Film Cameras",
      suggested_price: 42,
      item_specifics: { Brand: "Canon", Model: "AE-1" },
    };
    return { listing, usage: usage("analyze", models.analysisModel) };
  },

  async prepare(listing: ListingResult): Promise<PrepareResult> {
    const expiresAt = Date.now() + REVIEW_TTL_MS;
    const preparation: PreparedCategory = {
      categoryId: FAKE_CATEGORY_ID,
      categoryName: "Film Cameras",
      aspects: [],
      conditions: [{ value: FAKE_CONDITION, label: "Used" }],
      expiresAt,
      signature: signReview(FAKE_CATEGORY_ID, expiresAt),
      issues: [],
    };
    return {
      ok: true,
      listing: { ...listing, category_id: FAKE_CATEGORY_ID, ebay_condition: FAKE_CONDITION },
      preparation,
      usage: usage("prepare", undefined),
    };
  },

  async comps(listing: ListingResult): Promise<CompsSummary> {
    return {
      ok: true,
      query: listing.title,
      count: 3,
      median: 40,
      trimmedMean: 41,
      low: 30,
      high: 55,
      confidence: 0.8,
      basis: "3 fake comparable listings",
      checkedAt: "2026-01-01T00:00:00.000Z",
      sources: [1, 2].map((n) => ({
        id: `v1|10000000${n}|0`,
        title: `${listing.title} comparable ${n}`,
        url: `https://www.ebay.com/itm/10000000${n}`,
        price: 35 + n * 5,
        shipping: 5,
        total: 40 + n * 5,
        condition: "3000",
      })),
    };
  },

  async rewrite(listing: ListingResult, comps: CompsSummary, model?: string): Promise<RewriteResult> {
    return {
      title: `${listing.title} (rewritten)`.slice(0, 80),
      description: `${listing.description} Rewritten with ${comps.sources?.length ?? 0} references.`,
      references: comps.sources?.length ?? 0,
      usage: usage("rewrite", model),
    };
  },

  // Three sales, one a best offer (listed, left out of the stats).
  async soldComps(listing: ListingResult): Promise<SoldCompsSummary> {
    const sale = (n: number, price: number, extra: { bestOffer?: boolean; auction?: boolean } = {}) => ({
      id: `fake-sold-${n}`,
      title: `${listing.title} (sold ${n})`,
      url: `https://www.ebay.com/itm/${100_000_000_000 + n}`,
      price,
      shipping: 5,
      total: price + 5,
      condition: "3000",
      soldDate: `2026-01-0${n}`,
      bestOffer: extra.bestOffer ?? false,
      auction: extra.auction ?? false,
    });
    const sources = [sale(1, 30), sale(2, 35, { auction: true }), sale(3, 60, { bestOffer: true })];
    return {
      ok: true,
      query: listing.title,
      checkedAt: "2026-01-10T00:00:00.000Z",
      days: 90,
      // The same stats as the real check: totals of the sales that aren't best offers.
      ...compStats(sources.filter((s) => !s.bestOffer).map((s) => s.total)),
      basis: "2 fake sales",
      sources,
      usage: { used: 1, limit: 100, resetAt: "2026-02-01T00:00:00.000Z" },
    };
  },

  async ebayAccessToken(): Promise<string> {
    return "fake-token";
  },

  // URLs numbered from offset + 1, like photos uploaded in batches.
  async uploadPhotos(_token: string, images: WireImage[], sku: string, offset: number): Promise<string[]> {
    return images.map((_, i) => `https://i.ebayimg.com/fake/${sku}-${offset + i + 1}.jpg`);
  },

  async liveRecord(_token, kind, id, body) {
    const key = kind + "/" + id;
    const record = fakeRecords.get(key);
    if (!record) throw new Error("Unknown fake listing");
    if (!body) return structuredClone(record);
    const metadata = kind === "offer"
      ? ["sku", "marketplaceId", "format", "listing", "offerId", "status"]
      : ["sku", "locale"];
    fakeRecords.set(key, { ...Object.fromEntries(metadata.map(k => [k, record[k]])), ...structuredClone(body) });
  },

  // Same answer shapes as lib/ebay/publish.ts: success with ids, or
  // alreadyListed (with the live ids) when the SKU was published before.
  async publish(token: string, input: PublishInput): Promise<PublishResult> {
    const existing = published.get(input.sku);
    let result: PublishResult;
    if (existing) {
      result = {
        success: false,
        sku: input.sku,
        alreadyListed: true,
        ...existing,
        error: "This SKU is already live. Open the existing listing to confirm the previous attempt before posting again.",
      };
    } else {
      const n = skuNumber(input.sku);
      const ids = { listingId: String(110_000_000_000 + n), offerId: String(990_000_000 + n) };
      published.set(input.sku, ids);
      const { listing, sku } = input;
      fakeRecords.set("inventory_item/" + sku, {
        sku, locale: "en_US", condition: listing.ebay_condition, conditionDescription: listing.condition_notes,
        product: { title: listing.title, description: listing.description, imageUrls: input.imageUrls,
          aspects: Object.fromEntries(Object.entries(listing.item_specifics ?? {}).map(([k, v]) => [k, v.split(" | ")])) },
      });
      fakeRecords.set("offer/" + ids.offerId, {
        sku, offerId: ids.offerId, marketplaceId: EBAY_MARKETPLACE_ID, format: "FIXED_PRICE",
        status: "PUBLISHED", listing: { listingId: ids.listingId, listingStatus: "ACTIVE" },
        listingDescription: descriptionToHtml(listing.description),
        pricingSummary: { price: { currency: EBAY_CURRENCY, value: Number(listing.suggested_price).toFixed(2) } },
        listingPolicies: { paymentPolicyId: input.shipping?.paymentPolicyId },
      });
      result = { success: true, sku: input.sku, ...ids, warnings: [] };
    }
    fakePublishCalls.push({ token, input, result });
    return result;
  },
};
