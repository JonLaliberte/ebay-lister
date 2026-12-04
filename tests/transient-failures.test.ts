import { afterEach, describe, expect, it, vi } from "vitest";

// Exercises the REAL lib/services/analyze.ts and lib/services/prepare.ts (no
// mocking at the service boundary) end to end, including through
// lib/server/providers.ts's realProviders — proving the actual fix (an
// upstream 429/5xx/network failure is reported distinctly from a permanent
// one) rather than just providers.ts's status-to-error mapping table, which
// tests/providers.test.ts already covers with a fully mocked service.
//
// Only the deepest I/O is faked: the OpenAI client (for analyze) and the
// eBay taxonomy/session calls (for prepare).

vi.mock("@/lib/openai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openai")>()),
  getClient: vi.fn(),
}));
vi.mock("@/lib/ebay/session", () => ({ getAccessToken: vi.fn() }));
vi.mock("@/lib/ebay/taxonomy", () => ({
  suggestLeafCategories: vi.fn(),
  categoryAspects: vi.fn(),
  acceptedConditionIds: vi.fn(),
}));

import { analyzePhotos } from "@/lib/services/analyze";
import { prepareListing } from "@/lib/services/prepare";
import { getClient } from "@/lib/openai";
import { getAccessToken } from "@/lib/ebay/session";
import {
  acceptedConditionIds,
  categoryAspects,
  suggestLeafCategories,
} from "@/lib/ebay/taxonomy";
import { PauseQueueError, RetryLaterError } from "@/lib/server/queue";
import { realProviders } from "@/lib/server/providers";
import type { ListingResult } from "@/lib/types";

const images = [{ mediaType: "image/jpeg", data: "AAAA" }];

function apiError(status: number, message = `HTTP ${status}`): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

afterEach(() => {
  vi.clearAllMocks();
});

// ── analyze.ts ──────────────────────────────────────────────────────────────

describe("lib/services/analyze.ts: real upstream failures get distinct statuses", () => {
  function mockCreate(create: ReturnType<typeof vi.fn>) {
    vi.mocked(getClient).mockReturnValue({ responses: { create } } as any);
  }

  // A forced (non-"auto") profile skips the router call, so only the
  // analysis retry loop calls the mocked client.
  const body = { images, profile: "hard_goods" };

  async function runWithFakeTimers(): Promise<Response> {
    vi.useFakeTimers();
    try {
      const promise = analyzePhotos(body);
      await vi.runAllTimersAsync();
      return (await promise) as Response;
    } finally {
      vi.useRealTimers();
    }
  }

  it("reports a 429 from OpenAI as 429", async () => {
    mockCreate(vi.fn().mockRejectedValue(apiError(429, "rate limited")));
    const res = await runWithFakeTimers();
    expect(res.status).toBe(429);
    expect((await res.json()).ok).toBe(false);
  });

  it.each([500, 502, 503, 504])("reports HTTP %i from OpenAI as 503", async (status) => {
    mockCreate(vi.fn().mockRejectedValue(apiError(status, "server error")));
    const res = await runWithFakeTimers();
    expect(res.status).toBe(503);
  });

  it("reports a network/timeout failure as 503", async () => {
    for (const err of [
      new TypeError("fetch failed"),
      Object.assign(new Error("aborted"), { name: "AbortError" }),
    ]) {
      mockCreate(vi.fn().mockRejectedValue(err));
      const res = await runWithFakeTimers();
      expect(res.status).toBe(503);
    }
  });

  it("still reports an auth/billing failure as 401/402/403, not 503", async () => {
    mockCreate(vi.fn().mockRejectedValue(apiError(401, "invalid key")));
    const res = await runWithFakeTimers();
    expect(res.status).toBe(401);
  });

  it("reports everything else as 500", async () => {
    mockCreate(vi.fn().mockRejectedValue(new Error("model returned nonsense")));
    const res = await runWithFakeTimers();
    expect(res.status).toBe(500);
  });
});

describe("realProviders.analyze: transient real-service failures become RetryLaterError", () => {
  function mockCreate(create: ReturnType<typeof vi.fn>) {
    vi.mocked(getClient).mockReturnValue({ responses: { create } } as any);
  }

  // Attaches the rejection assertion to the promise before any fake timers
  // run, so vitest is already "listening" when it rejects — otherwise the
  // rejection is briefly unhandled between vi.runAllTimersAsync() settling it
  // and the caller awaiting it, which Node reports as a warning.
  async function expectRejection(matcher: abstract new (...args: any[]) => unknown) {
    vi.useFakeTimers();
    try {
      const assertion = expect(realProviders.analyze(images, {})).rejects.toBeInstanceOf(
        matcher,
      );
      await vi.runAllTimersAsync();
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  }

  it("throws RetryLaterError for a 429", async () => {
    mockCreate(vi.fn().mockRejectedValue(apiError(429)));
    await expectRejection(RetryLaterError);
  });

  it.each([500, 502, 503, 504])("throws RetryLaterError for upstream HTTP %i", async (status) => {
    mockCreate(vi.fn().mockRejectedValue(apiError(status)));
    await expectRejection(RetryLaterError);
  });

  it("keeps a permanent analysis failure as a counted error", async () => {
    mockCreate(vi.fn().mockRejectedValue(new Error("model returned nonsense")));
    vi.useFakeTimers();
    try {
      const result = realProviders.analyze(images, {}).catch((e) => e);
      await vi.runAllTimersAsync();
      const error = await result;
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(RetryLaterError);
      expect(error).not.toBeInstanceOf(PauseQueueError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws RetryLaterError for a connection error", async () => {
    mockCreate(vi.fn().mockRejectedValue(new TypeError("fetch failed")));
    await expectRejection(RetryLaterError);
  });

  it("throws PauseQueueError for an auth/billing failure", async () => {
    mockCreate(vi.fn().mockRejectedValue(apiError(401)));
    await expectRejection(PauseQueueError);
  });
});

// ── prepare.ts ──────────────────────────────────────────────────────────────

const listing: ListingResult = { title: "Blue mug", description: "A mug." };

describe("lib/services/prepare.ts: real upstream failures get distinct statuses", () => {
  it("reports a transient getAccessToken failure (token refresh 5xx) as 503, not 422", async () => {
    vi.mocked(getAccessToken).mockRejectedValue(apiError(503, "eBay token endpoint down"));
    const res = await prepareListing({
      listing: { ...listing, category_id: "12345" },
      images,
      enrich: true,
    });
    expect(res.status).toBe(503);
    expect((await res.json()).ok).toBe(false);
  });

  it("reports a transient getAccessToken network failure as 503", async () => {
    vi.mocked(getAccessToken).mockRejectedValue(new TypeError("fetch failed"));
    const res = await prepareListing({
      listing: { ...listing, category_id: "12345" },
      images,
      enrich: true,
    });
    expect(res.status).toBe(503);
  });

  it("reports a transient categoryAspects failure (eBay 429) as 503", async () => {
    vi.mocked(getAccessToken).mockResolvedValue(null);
    vi.mocked(categoryAspects).mockRejectedValue(apiError(429, "eBay rate limit"));
    vi.mocked(acceptedConditionIds).mockResolvedValue(new Set([3000]));
    const res = await prepareListing({
      listing: { ...listing, category_id: "12345" },
      images,
      enrich: true,
    });
    expect(res.status).toBe(503);
  });

  it("still reports a genuine validation failure (no resolvable category) as 422", async () => {
    vi.mocked(suggestLeafCategories).mockResolvedValue([]);
    const res = await prepareListing({ listing, images, enrich: true });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.ok).toBe(false);
  });

  it("still reports permanently-empty taxonomy data (not a transient error) as 422", async () => {
    vi.mocked(getAccessToken).mockResolvedValue(null);
    vi.mocked(categoryAspects).mockResolvedValue([]);
    vi.mocked(acceptedConditionIds).mockResolvedValue(new Set());
    const res = await prepareListing({
      listing: { ...listing, category_id: "12345" },
      images,
      enrich: true,
    });
    expect(res.status).toBe(422);
  });
});

describe("realProviders.prepare: transient real-service failures become RetryLaterError", () => {
  it("throws RetryLaterError when categoryAspects fails transiently", async () => {
    vi.mocked(getAccessToken).mockResolvedValue(null);
    vi.mocked(categoryAspects).mockRejectedValue(apiError(503, "eBay down"));
    vi.mocked(acceptedConditionIds).mockResolvedValue(new Set([3000]));
    await expect(
      realProviders.prepare({ ...listing, category_id: "12345" }, images),
    ).rejects.toBeInstanceOf(RetryLaterError);
  });

  it("resolves {ok:false} (not a throw) for a genuine validation failure", async () => {
    vi.mocked(suggestLeafCategories).mockResolvedValue([]);
    await expect(realProviders.prepare(listing, images)).resolves.toMatchObject({
      ok: false,
    });
  });
});
