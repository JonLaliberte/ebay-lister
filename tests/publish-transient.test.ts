import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { realProviders } from "@/lib/server/providers";
import { RetryLaterError } from "@/lib/server/queue";
import { preparedListing, samplePreparation, sampleShipping } from "./helpers/pipeline";

vi.mock("@/lib/ebay/taxonomy", () => ({
  categoryAspects: async () => [{ name: "Brand", required: false, mode: "FREE_TEXT", cardinality: "SINGLE", values: [] }],
  acceptedConditionIds: async () => new Set([3000]),
}));

beforeEach(() => vi.stubEnv("SESSION_SECRET", "s".repeat(64)));
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); });

function input() {
  const p = samplePreparation();
  return {
    sku: "Personal-0001", listing: preparedListing(), shipping: sampleShipping,
    review: { categoryId: p.categoryId, expiresAt: p.expiresAt, signature: p.signature },
    expectedPhotoCount: 1, imageUrls: ["https://i.ebayimg.com/photo.jpg"],
  };
}

function mockEbay(failure: "lookup" | "inventory" | "offer" | "publish", status: number, publishedDespiteFailure = false, errorId = 999) {
  let publishCalled = false;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(url).pathname;
    const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code });
    const fail = () => json({ errors: [{ errorId, message: "Upstream unavailable" }] }, status);
    if (path.endsWith("/offer") && method === "GET") {
      if (failure === "lookup") return fail();
      return json({ offers: publishedDespiteFailure && publishCalled
        ? [{ status: "PUBLISHED", offerId: "offer-1", listing: { listingId: "live-1" } }] : [] });
    }
    if (path.endsWith("/fulfillment_policy")) return json({ fulfillmentPolicies: [{ fulfillmentPolicyId: "fulfillment-1" }] });
    if (path.endsWith("/payment_policy")) return json({ paymentPolicies: [{ paymentPolicyId: "payment-1" }] });
    if (path.endsWith("/return_policy")) return json({ returnPolicies: [{ returnPolicyId: "returns-1", returnsAccepted: true }] });
    if (path.endsWith("/location")) return json({ locations: [{ merchantLocationKey: "home", merchantLocationStatus: "ENABLED" }] });
    if (path.includes("/inventory_item/") && method === "GET") return json({}, 404);
    if (path.includes("/inventory_item/") && method === "PUT") return failure === "inventory" ? fail() : json({});
    if (path.endsWith("/offer") && method === "POST") return failure === "offer" ? fail() : json({ offerId: "offer-1" });
    if (path.endsWith("/publish")) {
      publishCalled = true;
      return failure === "publish" ? fail() : json({ listingId: "live-1" });
    }
    throw new Error(`Unexpected eBay request: ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

it.each(["lookup", "inventory", "offer", "publish"] as const)("retries real HTTP 503 at %s without spending permanent attempts", async (stage) => {
  vi.useFakeTimers();
  mockEbay(stage, 503);
  const assertion = expect(realProviders.publish("token", input())).rejects.toBeInstanceOf(RetryLaterError);
  await vi.runAllTimersAsync();
  await assertion;
});

it("retries a real HTTP 429 from offer lookup", async () => {
  mockEbay("lookup", 429);
  await expect(realProviders.publish("token", input())).rejects.toBeInstanceOf(RetryLaterError);
});

it.each([
  ["inventory", 500], ["inventory", 400], ["offer", 400], ["publish", 400],
] as const)("retries error 25001 at %s with HTTP %i and preserves its hint", async (stage, status) => {
  vi.useFakeTimers();
  mockEbay(stage, status, false, 25001);
  const assertion = expect(realProviders.publish("token", input())).rejects.toMatchObject({
    name: "RetryLaterError",
    message: expect.stringMatching(/eBay error 25001.*Wait a minute and hit Post again/),
  });
  await vi.runAllTimersAsync();
  await assertion;
});

it("reconciles an ambiguous publish response before retrying", async () => {
  mockEbay("publish", 503, true);
  await expect(realProviders.publish("token", input())).resolves.toMatchObject({ success: true, listingId: "live-1" });
});

it("still returns a permanent validation rejection as an item failure", async () => {
  mockEbay("offer", 400);
  await expect(realProviders.publish("token", input())).resolves.toMatchObject({ success: false });
});

it("preserves a photo-upload HTTP outage instead of reporting a missing image", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("Unavailable", { status: 503 })));
  await expect(realProviders.uploadPhotos("token", [{ mediaType: "image/jpeg", data: "AAAA" }], "Personal-0001", 0))
    .rejects.toBeInstanceOf(RetryLaterError);
});
