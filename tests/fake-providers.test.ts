import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyReview } from "@/lib/review";
import type { WireImage } from "@/lib/images";
import type { PublishInput } from "@/lib/ebay/publish";

const img: WireImage = { mediaType: "image/jpeg", data: "AAAA" };
const images = (n: number) => Array.from({ length: n }, () => img);

beforeEach(() => {
  vi.stubEnv("SESSION_SECRET", "fake-provider-test-secret-0123456789abcdef");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("fakeProvidersEnabled", () => {
  it("is on only when NODE_ENV is test and LISTER_FAKE_PROVIDERS is 1", async () => {
    const { fakeProvidersEnabled } = await import("@/lib/server/fake-gate");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("LISTER_FAKE_PROVIDERS", "1");
    expect(fakeProvidersEnabled()).toBe(true);

    vi.stubEnv("LISTER_FAKE_PROVIDERS", "");
    expect(fakeProvidersEnabled()).toBe(false);

    vi.stubEnv("LISTER_FAKE_PROVIDERS", "true");
    expect(fakeProvidersEnabled()).toBe(false);

    vi.stubEnv("LISTER_FAKE_PROVIDERS", "1");
    vi.stubEnv("NODE_ENV", "production");
    expect(fakeProvidersEnabled()).toBe(false);

    vi.stubEnv("NODE_ENV", "development");
    expect(fakeProvidersEnabled()).toBe(false);
  });

  it("reads NODE_ENV at runtime", async () => {
    const { runtimeNodeEnv } = await import("@/lib/server/fake-gate");
    vi.stubEnv("NODE_ENV", "test");
    expect(runtimeNodeEnv()).toBe("test");
    vi.stubEnv("NODE_ENV", "production");
    expect(runtimeNodeEnv()).toBe("production");
  });
});

describe("registerFakeProviders", () => {
  it("serves the fakes only while the gate is open", async () => {
    const { fakeProviders } = await import("@/lib/server/fake-providers");
    const { getProviders, registerFakeProviders } = await import("@/lib/server/providers");
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("LISTER_FAKE_PROVIDERS", "1");
    registerFakeProviders(fakeProviders);
    expect(getProviders()).toBe(fakeProviders);

    vi.stubEnv("LISTER_FAKE_PROVIDERS", "");
    expect(getProviders()).not.toBe(fakeProviders);
    expect(() => registerFakeProviders(fakeProviders)).toThrow(/LISTER_FAKE_PROVIDERS/);
  });
});

describe("fakeProviders", () => {
  beforeEach(async () => {
    (await import("@/lib/server/fake-providers")).resetFakeProviders();
  });

  it("groups every two photos into one item named item-N", async () => {
    const { fakeProviders } = await import("@/lib/server/fake-providers");
    expect(await fakeProviders.sortPhotos(images(5))).toEqual({
      groups: [
        { name: "item-1", photoIndices: [0, 1] },
        { name: "item-2", photoIndices: [2, 3] },
        { name: "item-3", photoIndices: [4] },
      ],
      orphanIndices: [],
    });
  });

  it("writes a valid listing and records usage with the chosen model", async () => {
    const { fakeProviders } = await import("@/lib/server/fake-providers");
    const { parseListing } = await import("@/lib/validation");
    const result = await fakeProviders.analyze(images(2), { analysisModel: "gpt-6-sol" });
    expect(() => parseListing(result.listing)).not.toThrow();
    expect(result.listing.title.length).toBeLessThanOrEqual(80);
    expect(result.listing.category_hint).toBe("Film Cameras");
    expect(Number(result.listing.suggested_price)).toBeGreaterThan(0);
    expect(result.usage).toEqual([expect.objectContaining({ stage: "analyze", model: "gpt-6-sol", ok: true })]);
  });

  it("prepares a publishable category with a valid review signature", async () => {
    const { fakeProviders, FAKE_CATEGORY_ID, FAKE_CONDITION } = await import("@/lib/server/fake-providers");
    const { listing } = await fakeProviders.analyze(images(1), {});
    const prepared = await fakeProviders.prepare(listing, images(1));
    if (!prepared.ok) throw new Error("fake prepare should succeed");
    expect(prepared.listing).toMatchObject({ category_id: FAKE_CATEGORY_ID, ebay_condition: FAKE_CONDITION, title: listing.title });
    expect(prepared.preparation).toMatchObject({
      categoryId: FAKE_CATEGORY_ID,
      aspects: [],
      conditions: [{ value: FAKE_CONDITION, label: "Used" }],
      issues: [],
    });
    const { categoryId, expiresAt, signature } = prepared.preparation;
    expect(verifyReview(categoryId, expiresAt, signature)).toBe(true);
  });

  it("returns fixed comps, a fake token and eBay-hosted image URLs", async () => {
    const { fakeProviders } = await import("@/lib/server/fake-providers");
    const { listing } = await fakeProviders.analyze(images(1), {});
    expect(await fakeProviders.comps(listing)).toMatchObject({ ok: true, count: 3, median: 40, low: 30, high: 55 });
    expect(await fakeProviders.ebayAccessToken()).toBe("fake-token");
    expect(await fakeProviders.uploadPhotos("fake-token", images(2), "Personal-0007", 3)).toEqual([
      "https://i.ebayimg.com/fake/Personal-0007-4.jpg",
      "https://i.ebayimg.com/fake/Personal-0007-5.jpg",
    ]);
  });

  it("publishes once per SKU and reports a repeat as already listed", async () => {
    const { fakeProviders, fakePublishCalls } = await import("@/lib/server/fake-providers");
    const { listing } = await fakeProviders.analyze(images(1), {});
    const input: PublishInput = { sku: "Personal-0042", listing, imageUrls: ["https://i.ebayimg.com/fake/Personal-0042-1.jpg"] };
    const first = await fakeProviders.publish("fake-token", input);
    expect(first).toMatchObject({ success: true, sku: "Personal-0042" });
    expect(first.listingId).toMatch(/^\d+$/);
    const again = await fakeProviders.publish("fake-token", input);
    expect(again).toMatchObject({ success: false, alreadyListed: true, listingId: first.listingId, offerId: first.offerId });
    expect(fakePublishCalls.map((c) => c.input.sku)).toEqual(["Personal-0042", "Personal-0042"]);
  });
});
