import crypto from "node:crypto";
import sharp from "sharp";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/lib/server/db";
import { jobs, photos } from "@/lib/server/schema";
import { putVariant, type Variant } from "@/lib/server/photo-store";
import { createUpload } from "@/lib/server/uploads";
import { applyStage, createItem } from "@/lib/server/items";
import { toJson } from "@/lib/server/json";
import { signReview, verifyReview } from "@/lib/review";
import type { Providers } from "@/lib/server/providers";
import type { Job, JobKind } from "@/lib/server/queue";
import type { AiUsage } from "@/lib/ai-usage";
import type { CompsSummary, ListingResult, PreparedCategory, SoldCompsSummary } from "@/lib/types";
import type { ShippingSelection } from "@/lib/validation";
import type { PublishInput, PublishResult } from "@/lib/ebay/publish";

// Shared fixtures for the job tests: a realistic listing, a signed
// preparation, and providers that answer instantly without OpenAI or eBay.

export const CATEGORY_ID = "57988";
const HOUR = 3_600_000;

export function sampleListing(): ListingResult {
  return {
    title: "Patagonia Better Sweater Fleece Jacket Mens M Gray",
    description: "<p>Warm quarter-zip fleece in gray. Light pilling on the cuffs.</p>",
    brand: "Patagonia",
    size: "M",
    condition: "VERY_GOOD",
    suggested_price: 45,
    item_specifics: { Brand: "Patagonia", Size: "M" },
  };
}

// What preparation turns sampleListing() into: a resolved leaf category and a
// condition the category accepts.
export function preparedListing(): ListingResult {
  return { ...sampleListing(), category_id: CATEGORY_ID, ebay_condition: "USED_EXCELLENT" };
}

// Signed like lib/services/prepare.ts does: valid for 23 hours from signedAt.
export function samplePreparation(signedAt = Date.now()): PreparedCategory {
  const expiresAt = signedAt + 23 * HOUR;
  return {
    categoryId: CATEGORY_ID,
    categoryName: "Clothing, Shoes & Accessories > Men > Men's Clothing > Coats, Jackets & Vests",
    aspects: [],
    conditions: [{ value: "USED_EXCELLENT", label: "Pre-owned Good (3000)" }],
    expiresAt,
    signature: signReview(CATEGORY_ID, expiresAt),
    issues: [],
  };
}

export const sampleShipping: ShippingSelection = {
  fulfillmentPolicyId: "fulfillment-1",
  paymentPolicyId: "payment-1",
  returnPolicyId: "returns-1",
  locationKey: "home",
};

export function sampleComps(query: string): CompsSummary {
  return { ok: true, query, count: 5, median: 42, low: 30, high: 60, confidence: 0.8, basis: "5 active listings" };
}

export function sampleSoldComps(query: string): SoldCompsSummary {
  return {
    ok: true,
    query,
    checkedAt: "2026-09-01T00:00:00.000Z",
    days: 90,
    count: 4,
    median: 38,
    low: 30,
    high: 50,
    confidence: 0.3,
    basis: "4 sales",
    sources: [],
  };
}

export function usage(stage: string): AiUsage {
  return { stage, model: "fake-model", input: 100, output: 50, cacheRead: 0, cacheWrite: 0, ms: 1, ok: true };
}

// Providers that succeed instantly. Tests override the calls they exercise.
export function testProviders(overrides: Partial<Providers> = {}): Providers {
  return {
    ebayImport: () => { throw new Error("Unexpected eBay import"); },
    liveRecord: async () => { throw new Error("Unexpected live update"); },
    sortPhotos: async () => {
      throw new Error("sortPhotos is not used in this test");
    },
    analyze: async () => ({ listing: sampleListing(), usage: [usage("analyze")] }),
    prepare: async (listing) => ({
      ok: true,
      listing: { ...listing, category_id: CATEGORY_ID, ebay_condition: "USED_EXCELLENT" },
      preparation: samplePreparation(),
      usage: [usage("prepare")],
    }),
    comps: async (listing) => sampleComps(listing.title),
    soldComps: async (listing) => sampleSoldComps(listing.title),
    review: async () => ({ problems: [], usage: [usage("review")] }),
    rewrite: async (listing) => ({
      title: `${listing.title} rewritten`,
      description: `${listing.description} Rewritten.`,
      references: 1,
      usage: [usage("rewrite")],
    }),
    ebayAccessToken: async () => "test-user-token",
    uploadPhotos: async (_token, images, sku, offset) =>
      images.map((_, i) => `https://i.ebayimg.com/images/g/${sku}-${offset + i + 1}.jpg`),
    publish: async () => {
      throw new Error("publish is not used in this test");
    },
    ...overrides,
  };
}

let jpeg: Promise<Buffer> | null = null;
function tinyJpeg(): Promise<Buffer> {
  jpeg ??= sharp({ create: { width: 8, height: 8, channels: 3, background: "#777777" } })
    .jpeg()
    .toBuffer();
  return jpeg;
}

// An upload with `count` processed photos (all three copies on disk), grouped
// into one item in `grouped`. Photo ids come back in position order.
export async function makeItemWithPhotos(
  count: number,
  name = "fleece jacket",
): Promise<{ itemId: string; photoIds: string[] }> {
  const upload = await createUpload();
  const now = new Date();
  const photoIds = Array.from({ length: count }, () => crypto.randomUUID());
  await getDb()
    .insert(photos)
    .values(
      photoIds.map((id, i) => ({
        id,
        uploadId: upload.id,
        itemId: null,
        position: i,
        mediaType: "image/jpeg",
        analysisSelected: true,
        processedAt: now,
        createdAt: now,
        updatedAt: now,
      })),
    );
  const bytes = await tinyJpeg();
  const variants: Variant[] = ["preview", "analysis", "upload"];
  for (const id of photoIds) for (const v of variants) await putVariant(id, v, bytes);
  const itemId = await createItem({ uploadId: upload.id, name, photoIds });
  return { itemId, photoIds };
}

export async function jobsFor(itemId: string, kind: JobKind): Promise<Job[]> {
  return getDb()
    .select()
    .from(jobs)
    .where(and(eq(jobs.subjectId, itemId), eq(jobs.kind, kind)));
}

// A written, prepared item in `ready`, set directly (no jobs run). `preparedAt`
// is when its preparation was signed; `listing` overrides fields of the
// prepared listing.
export async function makeReadyItem(
  opts: { photos?: number; listing?: Partial<ListingResult>; preparedAt?: number } = {},
): Promise<{ itemId: string; photoIds: string[] }> {
  const made = await makeItemWithPhotos(opts.photos ?? 3);
  await applyStage(made.itemId, "confirm");
  await applyStage(made.itemId, "written_ready", {
    listing: toJson({ ...preparedListing(), ...opts.listing }),
    preparation: toJson(samplePreparation(opts.preparedAt)),
    shipping: toJson(sampleShipping),
    compsStatus: "unavailable",
  });
  return made;
}

// eBay stand-in that behaves like publishListing where posting depends on it.
// It refuses expired or forged review receipts. It refuses a photo count
// mismatch. It reports alreadyListed when the SKU is live, so a repeated
// publish never creates a second listing. It records every call.
export function fakeEbay() {
  const live = new Map<string, { listingId: string; offerId: string }>();
  const state = {
    token: "test-user-token" as string | null,
    reject: null as string | null,
    uploads: [] as { sku: string; offset: number; count: number }[],
    publishes: [] as PublishInput[],
    listingsCreated: 0,
  };
  const providers = testProviders({
    ebayAccessToken: async () => state.token,
    uploadPhotos: async (_token, images, sku, offset) => {
      state.uploads.push({ sku, offset, count: images.length });
      return images.map((_, i) => `https://i.ebayimg.com/images/g/${sku}-${offset + i + 1}.jpg`);
    },
    publish: async (_token, input): Promise<PublishResult> => {
      state.publishes.push(input);
      if (!input.review || !verifyReview(input.review.categoryId, input.review.expiresAt, input.review.signature))
        throw new Error("Prepare this category for review before publishing.");
      if (input.imageUrls?.length !== input.expectedPhotoCount)
        throw new Error("Every selected photo must upload before publication. Retry the failed uploads.");
      if (state.reject) return { success: false, sku: input.sku, error: state.reject };
      const existing = live.get(input.sku);
      if (existing)
        return {
          success: false,
          sku: input.sku,
          alreadyListed: true,
          ...existing,
          error: "This SKU is already live.",
        };
      state.listingsCreated++;
      const ids = { listingId: `11000000${state.listingsCreated}`, offerId: `5500${state.listingsCreated}` };
      live.set(input.sku, ids);
      return {
        success: true,
        sku: input.sku,
        ...ids,
        warnings: ["eBay's aspect schema was unavailable; published with generic specifics."],
      };
    },
  });
  return { state, providers };
}
