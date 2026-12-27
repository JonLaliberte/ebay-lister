import { beforeEach, expect, it, vi } from "vitest";
import { LiveListingError } from "@/lib/ebay/publish";
import { fakeProviders, fakeRecords, resetFakeProviders } from "@/lib/server/fake-providers";
import { liveRequest, planLiveUpdate } from "@/lib/server/live-listing";
import type { ItemView, ListingResult } from "@/lib/types";
import { preparedListing, sampleShipping } from "./helpers/pipeline";

const sku = "Personal-0001";
const listing = preparedListing();
let item: ItemView;
let offerId: string;
const liveRecord = vi.fn(fakeProviders.liveRecord);
const provider = { ...fakeProviders, liveRecord };
const update = (patch: Partial<ListingResult>, confirm?: string) =>
  planLiveUpdate(
    item,
    offerId,
    liveRequest.parse({
      liveVersion: "a".repeat(64),
      listing: { ...listing, ...patch },
      confirm,
    }),
    provider,
    "fake-token",
  );
const inventory = () => fakeRecords.get("inventory_item/" + sku)!;
const offer = () => fakeRecords.get("offer/" + offerId)!;
const writes = () => liveRecord.mock.calls.filter((call) => call[3]);

beforeEach(async () => {
  resetFakeProviders();
  liveRecord.mockReset();
  const ids = await provider.publish("fake-token", { sku, listing, shipping: sampleShipping });
  offerId = ids.offerId!;
  item = {
    id: "item",
    sku,
    listingId: ids.listingId,
    name: "Fleece",
    listing,
    stage: "posted",
    status: "done",
    revision: 1,
    photoIds: [],
    updatedAt: "",
    locationNote: "",
    uploadId: null,
  };
});

it("reads both before preview and confirmation, then changes just price on the latest offer", async () => {
  Object.assign(offer(), { availableQuantity: 4, listingDuration: "GTC", listingStartDate: "2026-01-01" });
  const patch = { suggested_price: 32.5 };
  const { confirmation, changes } = await update(patch);
  expect(changes).toEqual([{ field: "Price (USD)", from: "45.00", to: "32.50" }]);
  expect(writes()).toHaveLength(0);
  Object.assign(offer().pricingSummary as object, { originalRetailPrice: { value: "99.00" } });
  offer().listingPolicies = { bestOfferTerms: { bestOfferEnabled: true } };
  await update(patch, confirmation);
  expect(liveRecord.mock.calls.map((c) => c[1])).toEqual([
    "inventory_item",
    "offer",
    "inventory_item",
    "offer",
    "offer",
  ]);
  for (const field of ["listing", "availableQuantity", "listingDuration", "listingStartDate"])
    expect(writes()[0][3]).not.toHaveProperty(field);
  expect(offer()).toMatchObject({
    pricingSummary: { price: { value: "32.50", currency: "USD" }, originalRetailPrice: { value: "99.00" } },
    listingPolicies: { bestOfferTerms: { bestOfferEnabled: true } },
  });
});

it("rechecks the Personal price drop before confirmation and never sends quantity", async () => {
  item.postedAt = "2020-01-01T00:00:00Z";
  item.compsStatus = "ready";
  item.comps = { ok: true, query: "", basis: "", count: 3, confidence: 1, median: 30 };
  offer().availableQuantity = 7;
  const lower = (confirm?: string) => planLiveUpdate(item, offerId,
    liveRequest.parse({ liveVersion: "a".repeat(64), lowerTo: 40.5, confirm }), provider, "fake-token");
  const { confirmation } = await lower();
  item.comps.count = 2;
  await expect(lower(confirmation)).rejects.toThrow(/suggestion/);
  item.comps.count = 3;
  const price = (offer().pricingSummary as { price: { value: string } }).price;
  price.value = "38.00";
  await expect(lower()).rejects.toThrow(/price changed/);
  price.value = "45.00";
  item.sku = "STORE-42";
  await expect(lower(confirmation)).rejects.toThrow(/Personal/);
  item.sku = sku;
  expect(writes()).toHaveLength(0);
  await lower(confirmation);
  expect(writes()).toHaveLength(1);
  expect(writes()[0][1]).toBe("offer");
  expect(writes()[0][3]).not.toHaveProperty("availableQuantity");
  expect(offer().pricingSummary).toMatchObject({ price: { value: "40.50" } });
});

it("rechecks traffic on a sparse listing and never discounts for low visibility", async () => {
  item.postedAt = "2020-01-01T00:00:00Z";
  const request = liveRequest.parse({ liveVersion: "a".repeat(64), lowerTo: 40.5 });
  const counts = { views: 112, watchers: 0 };
  const engagement = { listings: { [item.listingId!]: counts }, reconnect: false };
  const { confirmation } = await planLiveUpdate(item, offerId, request, provider, "token", engagement);
  counts.views = 12;
  await expect(planLiveUpdate(item, offerId, { ...request, confirm: confirmation }, provider, "token", engagement))
    .rejects.toThrow(/suggestion/);
  expect(writes()).toHaveLength(0);
});

it("preserves unedited specifics and eBay-only inventory fields", async () => {
  inventory().groupIds = ["group"];
  inventory().availability = {
    shipToLocationAvailability: { quantity: 2, allocationByFormat: { fixedPrice: 2 } },
    pickupAtLocationAvailability: [{ merchantLocationKey: "store", quantity: 3 }],
  };
  inventory().product = {
    title: "Edited elsewhere",
    aspects: { Brand: ["Other"], Size: ["M"], Fabric: ["Wool"] },
    videoIds: ["video"],
  };
  const patch = { item_specifics: { Brand: "Patagonia", Size: "L" } };
  const preview = await update(patch);
  await update(patch, preview.confirmation);
  expect(writes()).toHaveLength(1);
  expect(writes()[0][3]).not.toHaveProperty("groupIds");
  expect(writes()[0][3]?.availability).toEqual({
    pickupAtLocationAvailability: [{ merchantLocationKey: "store" }],
  });
  expect(inventory().product).toEqual({
    title: "Edited elsewhere",
    aspects: { Brand: ["Other"], Size: ["L"], Fabric: ["Wool"] },
    videoIds: ["video"],
  });
});

it("refuses stale previews and mismatched listing IDs before any write", async () => {
  const patch = { title: "New title" };
  const preview = await update(patch);
  Object.assign(inventory().product as object, { title: "Changed elsewhere" });
  await expect(update(patch, preview.confirmation)).rejects.toThrow(/preview/i);
  offer().listing = { listingId: "another" };
  await expect(update(patch)).rejects.toThrow(/verify/i);
  expect(writes()).toHaveLength(0);
});

it("explains a partial success and only retries the missing offer change", async () => {
  const patch = { description: "Warm & soft" };
  const preview = await update(patch);
  liveRecord.mockImplementation(async (...args) => {
    if (args[1] === "offer" && args[3]) throw new LiveListingError("Offer rejected");
    return fakeProviders.liveRecord(...args);
  });
  await expect(update(patch, preview.confirmation)).rejects.toThrow(/Inventory updated.*Offer rejected/);
  liveRecord.mockReset();
  await update(patch, (await update(patch)).confirmation);
  expect(writes()).toHaveLength(1);
  expect(offer().listingDescription).toBe("<p>Warm &amp; soft</p>");
});

it("previews and restores missing policy IDs and dimensions without clobbering fresh fields", async () => {
  item.shipping = { ...sampleShipping, lengthIn: 9, widthIn: 4, heightIn: 2 };
  offer().listingPolicies = { bestOfferTerms: { bestOfferEnabled: true }, returnPolicyId: "fresh" };
  const request = liveRequest.parse({
    liveVersion: "a".repeat(64), listing,
    shipping: { ...item.shipping, lengthIn: 12, paymentPolicyId: "new" },
  });
  const { confirmation, changes } = await planLiveUpdate(item, offerId, request, provider, "fake-token");
  expect(changes.map(c => c.field)).toEqual(["Shipping policy", "Payment policy", "length (in)", "width (in)", "height (in)"]);
  await planLiveUpdate(item, offerId, { ...request, confirm: confirmation }, provider, "fake-token");
  expect(offer().listingPolicies).toEqual({
    bestOfferTerms: { bestOfferEnabled: true }, returnPolicyId: "fresh",
    fulfillmentPolicyId: sampleShipping.fulfillmentPolicyId, paymentPolicyId: "new",
  });
  expect(inventory().packageWeightAndSize).toMatchObject({
    dimensions: { unit: "INCH", length: 12, width: 4, height: 2 },
  });
});
