import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { postIssues, refreshPreparation, REVIEW_TTL_MS } from "@/lib/server/post-checks";
import { signReview, verifyReview } from "@/lib/review";
import type { ItemView, ListingResult, PreparedCategory } from "@/lib/types";

const HOUR = 3_600_000;

beforeEach(() => vi.stubEnv("SESSION_SECRET", "s".repeat(64)));
afterEach(() => vi.unstubAllEnvs());

function preparation(signedAt: number, categoryId = "57988"): PreparedCategory {
  const expiresAt = signedAt + 23 * HOUR;
  return {
    categoryId,
    categoryName: "Coats, Jackets & Vests",
    aspects: [],
    conditions: [{ value: "USED_EXCELLENT", label: "Pre-owned Good (3000)" }],
    expiresAt,
    signature: signReview(categoryId, expiresAt),
    issues: [],
  };
}

function view(p: PreparedCategory | undefined, listing: Partial<ListingResult> = {}): ItemView {
  return {
    id: "item-1",
    sku: "Personal-0001",
    name: "fleece jacket",
    photoIds: ["p1", "p2"],
    status: "done",
    stage: "ready",
    uploadId: null,
    locationNote: "",
    revision: 3,
    updatedAt: new Date().toISOString(),
    listing: {
      title: "Patagonia Better Sweater Fleece Jacket Mens M Gray",
      description: "<p>Warm fleece.</p>",
      category_id: "57988",
      ebay_condition: "USED_EXCELLENT",
      suggested_price: 45,
      ...listing,
    },
    preparation: p,
    shipping: {
      fulfillmentPolicyId: "fulfillment-1",
      paymentPolicyId: "payment-1",
      returnPolicyId: "returns-1",
      locationKey: "home",
    },
  };
}

it("accepts a preparation signed 30 hours ago", () => {
  expect(postIssues(view(preparation(Date.now() - 30 * HOUR)))).toEqual([]);
});

it("still requires a preparation for the listing's category", () => {
  expect(postIssues(view(undefined))).toContain("Prepare this category before publishing.");
  expect(postIssues(view(preparation(Date.now(), "11484")))).toContain("Prepare this category before publishing.");
});

it("still reports every other issue", () => {
  const issues = postIssues(view(preparation(Date.now()), { suggested_price: "" }));
  expect(issues).toEqual(["Enter a positive price."]);
});

it("re-signs with a fresh 23-hour receipt that publishListing accepts", () => {
  const now = Date.now();
  const old = preparation(now - 30 * HOUR);
  expect(verifyReview(old.categoryId, old.expiresAt, old.signature)).toBe(false);

  const fresh = refreshPreparation(old, now);

  expect(fresh.expiresAt).toBe(now + REVIEW_TTL_MS);
  expect(verifyReview(fresh.categoryId, fresh.expiresAt, fresh.signature)).toBe(true);
  expect({ ...fresh, expiresAt: old.expiresAt, signature: old.signature }).toEqual(old);
});
