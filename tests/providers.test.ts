import { afterEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

vi.mock("@/lib/services/analyze", () => ({ analyzePhotos: vi.fn() }));
vi.mock("@/lib/services/prepare", () => ({ prepareListing: vi.fn() }));
vi.mock("@/lib/services/research", () => ({ researchListing: vi.fn() }));
vi.mock("@/lib/ebay/session", () => ({ getAccessToken: vi.fn() }));
vi.mock("@/lib/ebay/publish", () => ({ uploadPhotos: vi.fn(), publishListing: vi.fn(), liveRecord: vi.fn() }));
vi.mock("@/lib/openai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openai")>()),
  getClient: vi.fn(() => ({})),
}));
vi.mock("@/lib/sortPipeline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sortPipeline")>()),
  sortPhotos: vi.fn(),
}));

import { analyzePhotos } from "@/lib/services/analyze";
import { prepareListing } from "@/lib/services/prepare";
import { researchListing } from "@/lib/services/research";
import { getAccessToken } from "@/lib/ebay/session";
import { publishListing, uploadPhotos } from "@/lib/ebay/publish";
import { getClient, OpenAIAuthError } from "@/lib/openai";
import { SortUnavailableError, sortPhotos } from "@/lib/sortPipeline";
import { PauseQueueError, RetryLaterError } from "@/lib/server/queue";
import {
  getProviders,
  realProviders,
  registerFakeProviders,
  fitImageBudget,
  setProvidersForTest,
  type Providers,
} from "@/lib/server/providers";
import type { ListingResult } from "@/lib/types";

const images = [{ mediaType: "image/jpeg", data: "AAAA" }];
const listing: ListingResult = { title: "Blue mug", description: "A mug." };
const usage = [{ stage: "analysis", model: "m", input: 1, output: 1, cacheRead: 0, cacheWrite: 0, ms: 1, ok: true }];
// The services' return types are unions of typed NextResponses; the providers
// only read status and JSON, so any response body will do here.
const json = (body: unknown, status = 200) =>
  NextResponse.json(body, { status }) as never;
const apiError = (status: number, message = `HTTP ${status}`) =>
  Object.assign(new Error(message), { status });

afterEach(() => {
  vi.clearAllMocks();
  setProvidersForTest(null);
  delete process.env.LISTER_FAKE_PROVIDERS;
});

describe("real providers: OpenAI calls", () => {
  it("sortPhotos returns the pipeline result", async () => {
    vi.mocked(sortPhotos).mockResolvedValue({ groups: [], orphanIndices: [0] });
    await expect(realProviders.sortPhotos(images, "gpt-6-sol")).resolves.toEqual({
      groups: [],
      orphanIndices: [0],
    });
    expect(sortPhotos).toHaveBeenCalledWith({}, images, "gpt-6-sol");
  });

  it("sortPhotos pauses on auth/billing failures", async () => {
    vi.mocked(sortPhotos).mockRejectedValue(new OpenAIAuthError("OpenAI rejected your API key (401).", 401));
    await expect(realProviders.sortPhotos(images)).rejects.toBeInstanceOf(PauseQueueError);
    vi.mocked(sortPhotos).mockRejectedValue(Object.assign(new Error("quota"), { status: 429, code: "insufficient_quota" }));
    await expect(realProviders.sortPhotos(images)).rejects.toBeInstanceOf(PauseQueueError);
  });

  it("sortPhotos retries later on SortUnavailableError, 429, 5xx and network errors", async () => {
    for (const e of [
      new SortUnavailableError("all batches failed"),
      apiError(429),
      apiError(503),
      new TypeError("fetch failed"),
      Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    ]) {
      vi.mocked(sortPhotos).mockRejectedValueOnce(e);
      await expect(realProviders.sortPhotos(images)).rejects.toBeInstanceOf(RetryLaterError);
    }
  });

  it("sortPhotos lets other errors through unchanged", async () => {
    const e = new Error("bad input");
    vi.mocked(sortPhotos).mockRejectedValue(e);
    await expect(realProviders.sortPhotos(images)).rejects.toBe(e);
  });

  it("a missing OPENAI_API_KEY pauses the queue", async () => {
    vi.mocked(getClient).mockImplementationOnce(() => {
      throw new Error("OPENAI_API_KEY is not set.");
    });
    await expect(realProviders.sortPhotos(images)).rejects.toThrow(PauseQueueError);
  });

  it("analyze unwraps the service response and passes the models", async () => {
    vi.mocked(analyzePhotos).mockResolvedValue(json({ ok: true, listing, usage }));
    await expect(
      realProviders.analyze(images, { analysisModel: "gpt-6-astra", routerModel: "gpt-6-luna" }),
    ).resolves.toEqual({ listing, usage });
    expect(analyzePhotos).toHaveBeenCalledWith({
      images,
      profile: "auto",
      analysisModel: "gpt-6-astra",
      routerModel: "gpt-6-luna",
    });
  });

  it("analyze passes the seller's instructions and locked values", async () => {
    vi.mocked(analyzePhotos).mockResolvedValue(json({ ok: true, listing, usage }));
    await realProviders.analyze(images, {}, { instructions: "Tested.", lockedFacts: "- Brand: Nike" });
    expect(analyzePhotos).toHaveBeenLastCalledWith(
      expect.objectContaining({ sellerInstructions: "Tested.", lockedFacts: "- Brand: Nike" }),
    );
  });

  // The full 401→Pause / 429,503→Retry mapping for statuses the REAL
  // analyzePhotos actually produces is covered end to end, against the real
  // service, in tests/transient-failures.test.ts. This just confirms
  // responseError()'s generic table also covers codes the current service
  // doesn't happen to emit today (502/504/400), so the provider's contract
  // doesn't silently narrow if that ever changes.
  it("also maps 502/504 to retry-later and 400 to a plain error", async () => {
    for (const status of [502, 504]) {
      vi.mocked(analyzePhotos).mockResolvedValueOnce(json({ ok: false, error: "busy" }, status));
      await expect(realProviders.analyze(images, {})).rejects.toBeInstanceOf(RetryLaterError);
    }
    vi.mocked(analyzePhotos).mockResolvedValueOnce(json({ ok: false, error: "nope" }, 400));
    const err = await realProviders.analyze(images, {}).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(RetryLaterError);
    expect(err).not.toBeInstanceOf(PauseQueueError);
    expect(err.message).toBe("nope");
  });

  // The 401→Pause and 503→Retry mapping is covered end to end, against the
  // real prepareListing, in tests/transient-failures.test.ts. This just
  // confirms the provider still passes through an ok result and a 422
  // ("could not prepare") response as values, unchanged from before that fix.
  it("prepare returns ok results and 422 failures as values", async () => {
    const preparation = { categoryId: "1", categoryName: "Mugs", aspects: [], conditions: [], expiresAt: 1, signature: "s", issues: [] };
    vi.mocked(prepareListing).mockResolvedValueOnce(json({ ok: true, listing, preparation, usage }));
    await expect(realProviders.prepare(listing, images)).resolves.toEqual({ ok: true, listing, preparation, usage });
    expect(prepareListing).toHaveBeenCalledWith({ listing, images, enrich: true });
    vi.mocked(prepareListing).mockResolvedValueOnce(json({ ok: false, error: "No category", usage }, 422));
    await expect(realProviders.prepare(listing, images)).resolves.toEqual({ ok: false, error: "No category", usage });
  });
});

describe("real providers: eBay calls", () => {
  it("comps returns the summary, or null when unavailable", async () => {
    const comps = { ok: true, query: "mug", count: 3, confidence: 0.5, basis: "active" };
    vi.mocked(researchListing).mockResolvedValueOnce(json({ ok: true, comps }));
    await expect(realProviders.comps(listing)).resolves.toEqual(comps);
    vi.mocked(researchListing).mockResolvedValueOnce(json({ ok: false, error: "Market check unavailable." }));
    await expect(realProviders.comps(listing)).resolves.toBeNull();
  });

  it("passes token, upload and publish results through", async () => {
    vi.mocked(getAccessToken).mockResolvedValue("tok");
    vi.mocked(uploadPhotos).mockResolvedValue(["https://i.ebayimg.com/1.jpg"]);
    vi.mocked(publishListing).mockResolvedValue({ success: true, sku: "Personal-0001", listingId: "123" });
    await expect(realProviders.ebayAccessToken()).resolves.toBe("tok");
    await expect(realProviders.uploadPhotos("tok", images, "Personal-0001", 3)).resolves.toEqual([
      "https://i.ebayimg.com/1.jpg",
    ]);
    expect(uploadPhotos).toHaveBeenCalledWith("tok", images, "Personal-0001", 3);
    await expect(
      realProviders.publish("tok", { sku: "Personal-0001", listing }),
    ).resolves.toMatchObject({ success: true, listingId: "123" });
  });

  it("maps eBay 429/5xx and network failures to retry-later, never to a pause", async () => {
    vi.mocked(uploadPhotos).mockRejectedValueOnce(apiError(429));
    await expect(realProviders.uploadPhotos("tok", images, "S", 0)).rejects.toBeInstanceOf(RetryLaterError);
    vi.mocked(publishListing).mockRejectedValueOnce(new TypeError("fetch failed"));
    await expect(realProviders.publish("tok", { sku: "S", listing })).rejects.toBeInstanceOf(RetryLaterError);
    vi.mocked(getAccessToken).mockRejectedValueOnce(apiError(500));
    await expect(realProviders.ebayAccessToken()).rejects.toBeInstanceOf(RetryLaterError);
    const policy = new Error("Choose an existing eBay payment policy.");
    vi.mocked(publishListing).mockRejectedValueOnce(policy);
    await expect(realProviders.publish("tok", { sku: "S", listing })).rejects.toBe(policy);
  });
});

describe("fitImageBudget", () => {
  const img = (chars: number) => ({ mediaType: "image/jpeg", data: "A".repeat(chars) });

  it("keeps photos in order while they fit the services' request limits", () => {
    const many = Array.from({ length: 30 }, () => img(100_000));
    expect(fitImageBudget(many)).toHaveLength(24);
    const big = Array.from({ length: 10 }, () => img(500_000));
    const fitted = fitImageBudget(big);
    expect(fitted).toHaveLength(7);
    expect(fitted.reduce((n, x) => n + x.data.length, 0)).toBeLessThan(3_800_000);
  });

  it("skips a single photo that is too large on its own", () => {
    const out = fitImageBudget([img(3_000_000), img(1000)]);
    expect(out.map((x) => x.data.length)).toEqual([1000]);
  });

  it("the real writer and preparer receive the fitted list", async () => {
    const big = Array.from({ length: 10 }, () => img(500_000));
    vi.mocked(analyzePhotos).mockResolvedValue(json({ ok: true, listing, usage }));
    await realProviders.analyze(big, {});
    expect(vi.mocked(analyzePhotos).mock.calls[0][0]).toMatchObject({ images: big.slice(0, 7) });
    vi.mocked(prepareListing).mockResolvedValue(json({ ok: false, error: "x", usage }, 422));
    await realProviders.prepare(listing, big);
    expect(vi.mocked(prepareListing).mock.calls[0][0].images).toHaveLength(7);
  });
});

describe("provider selection", () => {
  const fake = { ...realProviders } as Providers;

  it("returns the real providers by default and the test override when set", () => {
    expect(getProviders()).toBe(realProviders);
    setProvidersForTest(fake);
    expect(getProviders()).toBe(fake);
  });

  it("uses registered fakes only with LISTER_FAKE_PROVIDERS=1 under NODE_ENV=test", () => {
    expect(() => registerFakeProviders(fake)).toThrow(/LISTER_FAKE_PROVIDERS/);
    process.env.LISTER_FAKE_PROVIDERS = "1";
    registerFakeProviders(fake);
    expect(getProviders()).toBe(fake);
    delete process.env.LISTER_FAKE_PROVIDERS;
    expect(getProviders()).toBe(realProviders);
  });

  it("setProvidersForTest refuses to run outside tests", () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      expect(() => setProvidersForTest(fake)).toThrow(/only for tests/);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
