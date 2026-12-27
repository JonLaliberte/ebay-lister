import { expect, it } from "vitest";
import { acceptComps } from "@/lib/ebay/comps";
import { priceDrop, compSearchKey } from "@/lib/price-drop";
import type { ItemView } from "@/lib/types";

const now = Date.UTC(2026, 11, 26);
const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
const listing = {
  title: "Lamp",
  description: "",
  suggested_price: 55,
  priceChangedAt: ago(14),
};
const comps = {
  ok: true,
  count: 3,
  median: 50,
  confidence: 1,
  query: "Lamp",
  basis: "",
};
const item: ItemView = {
  listing,
  comps,
  postedAt: ago(30),
  compsStatus: "ready",
  listingId: "123",
  sku: "Personal-0001",
  stage: "posted",
  status: "done",
  id: "1",
  name: "Lamp",
  revision: 1,
  locationNote: "",
  updatedAt: ago(0),
  photoIds: [],
  uploadId: null,
};
const suggest = (patch: Partial<ItemView> = {}) =>
  priceDrop({ ...item, ...patch }, now);

it("includes the exact thresholds, rejects earlier or stale checks and caps the discount in cents", () => {
  expect(suggest()).toEqual({
    traffic: false,
    price: 50,
    reason: "Live 30 days · Median of 3 active comps $50.00",
  });
  expect(suggest({ postedAt: ago(29.99) })).toBeNull();
  expect(
    suggest({ listing: { ...listing, priceChangedAt: ago(13.99) } }),
  ).toBeNull();
  expect(
    suggest({ listing: { ...listing, suggested_price: 54.99 } }),
  ).toBeNull();
  expect(
    suggest({ listing: { ...listing, suggested_price: 60.01 } })?.price,
  ).toBe(54.01);
  expect(suggest({ comps: { ...comps, count: 2 } })).toBeNull();
  expect(suggest({ compsStatus: "stale" })).toBeNull();
  expect(suggest({ stage: "ready" })).toBeNull();
  expect(suggest({ sku: "STORE-1" })).toBeNull();
});

it("prefers sold comps for this listing and ignores checks for a different search", () => {
  const soldComps = {
    ...comps,
    median: 35,
    checkedAt: ago(1),
    days: 90,
    sources: [],
    searchKey: compSearchKey(listing),
  };
  expect(suggest({ soldComps })?.price).toBe(49.5);
  // Legacy checks only recorded the text, not the condition or category.
  expect(
    suggest({ soldComps: { ...soldComps, searchKey: undefined } })?.price,
  ).toBe(50);
  expect(suggest({ soldComps: { ...soldComps, count: 2 } })?.price).toBe(50);
  expect(
    suggest({ soldComps: { ...soldComps, searchKey: "old" } })?.price,
  ).toBe(50);
});

it("uses traffic only with too few comps, and prioritizes visibility for low views", () => {
  const sparse = { ...item, comps: { ...comps, count: 2 } };
  const counts = { views: 112, watchers: 0 };
  expect(priceDrop(sparse, now, counts)?.price).toBe(49.5);
  expect(priceDrop(sparse, now, { views: 29, watchers: 2 })?.reason).toMatch(
    /Low visibility/,
  );
  expect(priceDrop(sparse, now, { views: 29 })?.price).toBeNull();
  expect(priceDrop(sparse, now, { watchers: 0 })?.price).toBeNull();
  expect(priceDrop(sparse, now, { watchers: 2 })?.price).toBe(52.25);
  expect(priceDrop(sparse, now, { views: 30 })?.price).toBe(52.25);
  expect(priceDrop({ ...sparse, postedAt: ago(29) }, now, counts)).toBeNull();
  expect(
    priceDrop(
      { ...sparse, listing: { ...listing, priceChangedAt: ago(13) } },
      now,
      counts,
    ),
  ).toBeNull();
  expect(
    priceDrop(
      { ...item, listing: { ...listing, suggested_price: 52 } },
      now,
      counts,
    ),
  ).toBeNull();
});

it("excludes the live listing in both Browse and sold ID formats", () => {
  const candidates = ["123", "v1|123|0", "1234"].map((id) => ({
    id,
    price: 40,
    title: "Lamp",
    url: "https://www.ebay.com/itm/" + id,
  }));
  expect(acceptComps(listing, candidates, "123")).toEqual([candidates[2]]);
});
