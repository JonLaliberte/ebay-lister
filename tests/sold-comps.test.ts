import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchSoldComps, SoldCompsError, soldCompsKeyword } from "@/lib/services/sold-comps";
import type { ListingResult } from "@/lib/types";

const KEY = "sc_test_secret_key";
const NOW = new Date("2026-09-28T12:00:00Z");

const camera: ListingResult = {
  title: "Canon AE-1 35mm Film Camera Body",
  description: "",
  brand: "Canon",
  item_type: "Film Camera",
  condition: "GOOD",
  category_id: "15230",
  item_specifics: { Brand: "Canon", Model: "AE-1" },
};

function sale(id: string, over: Record<string, unknown> = {}) {
  return {
    itemId: id,
    url: `https://www.ebay.com/itm/${id}?nordt=true`,
    title: "Canon AE-1 35mm Film Camera Body Black",
    conditionId: 3000,
    buyingFormat: "buyItNow",
    bestOfferAccepted: false,
    endedAt: "2026-09-20",
    soldPrice: "100.00",
    soldCurrency: "USD",
    shippingPrice: "10.00",
    shippingCurrency: "USD",
    shippingType: "paid",
    epid: null,
    fullResThumbnailUrl: `https://i.ebayimg.com/images/g/${id}/s-l1600.webp`,
    ...over,
  };
}

let calls: { url: URL; headers: Headers }[] = [];
function answer(status: number, body: unknown, headers: Record<string, string> = {}) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url: new URL(url), headers: new Headers(init.headers) });
      return new Response(JSON.stringify(body), { status, headers });
    }),
  );
}

beforeEach(() => {
  process.env.SOLDCOMPS_API_KEY = KEY;
  delete process.env.PRICE_MARKUP_PERCENT;
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.SOLDCOMPS_API_KEY;
});

describe("searchSoldComps", () => {
  it("makes one search with the item's query, minus-words, condition and window", async () => {
    answer(200, { items: [] });
    await searchSoldComps(camera, NOW);
    expect(calls).toHaveLength(1);
    const { url, headers } = calls[0];
    expect(url.origin + url.pathname).toBe("https://api.sold-comps.com/v1/scrape");
    const p = url.searchParams;
    expect(p.get("keyword")).toBe("Canon AE-1 Film Camera -lot -bundle -parts -broken -repro -replica");
    expect(p.get("itemCondition")).toBe("used");
    expect(p.get("soldAfter")).toBe("2026-06-30");
    expect(p.get("count")).toBe("40");
    expect(p.get("categoryId")).toBe("15230");
    expect(p.get("hydrateBoa")).toBe("false");
    expect(p.get("ebaySite")).toBe("ebay.com");
    expect(p.has("page")).toBe(false);
    expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(headers.get("x-credit-source")).toBe("subscription-only");
  });

  it("searches new sales for a new item", async () => {
    answer(200, { items: [] });
    await searchSoldComps({ ...camera, ebay_condition: "NEW" }, NOW);
    expect(calls[0].url.searchParams.get("itemCondition")).toBe("new");
  });

  it("keeps a minus-word out when the item is described with it", () => {
    expect(soldCompsKeyword("LEGO Parts Pack")).toBe("LEGO Parts Pack -lot -bundle -broken -repro -replica");
  });

  it("parses string prices, adds known shipping, and rejects other currencies", async () => {
    answer(200, {
      items: [
        sale("1", { soldPrice: "1,200.50", shippingType: "free", shippingPrice: "0.00" }),
        sale("2"),
        sale("3", { soldCurrency: "GBP" }),
        sale("4", { soldCurrency: null }),
        sale("5", { shippingType: "unknown", shippingPrice: null }),
        sale("6", { soldPrice: "n/a" }),
      ],
    });
    const r = await searchSoldComps(camera, NOW);
    expect(r.sources.map((s) => [s.id, s.price, s.shipping, s.total])).toEqual([
      ["1", 1200.5, 0, 1200.5],
      ["2", 100, 10, 110],
      ["5", 100, undefined, undefined],
    ]);
    expect(r.count).toBe(2);
    expect(r.sources[0].imageUrl).toBe("https://i.ebayimg.com/images/g/1/s-l1600.webp");
    expect(r.sources[0].soldDate).toBe("2026-09-20");
  });

  it("applies the active check's identity and quality filters", async () => {
    answer(200, {
      items: [
        sale("1"),
        sale("2", { title: "Canon AE-1 Program Film Camera Lot of 3" }),
        sale("3", { title: "Nikon FM2 Film Camera" }),
        sale("4", { conditionId: 1000 }),
        sale("5", { url: "https://example.com/itm/5" }),
        sale("1"),
      ],
    });
    const r = await searchSoldComps(camera, NOW);
    expect(r.sources.map((s) => s.id)).toEqual(["1"]);
  });

  it("lists best offers but leaves them out of the stats", async () => {
    answer(200, {
      items: [
        sale("1", { soldPrice: "90.00" }),
        sale("2", { soldPrice: "110.00", buyingFormat: "auction", bidCount: 7 }),
        sale("3", { soldPrice: "400.00", bestOfferAccepted: true }),
      ],
    });
    const r = await searchSoldComps(camera, NOW);
    expect(r.sources.map((s) => [s.id, s.bestOffer, s.auction])).toEqual([
      ["1", false, false],
      ["2", false, true],
      ["3", true, false],
    ]);
    expect(r.count).toBe(2);
    expect(r.median).toBe(110);
    expect(r.high).toBeLessThan(400);
    expect(r.basis).toContain("1 best-offer sale left out");
  });

  it("applies the storewide markup to the median it offers", async () => {
    process.env.PRICE_MARKUP_PERCENT = "50";
    answer(200, { items: [sale("1")] });
    const r = await searchSoldComps(camera, NOW);
    expect(r.median).toBe(110);
    expect(r.listPrice).toBe(165);
  });

  it("reads the account's monthly usage from the headers", async () => {
    answer(200, { items: [] }, {
      "X-Usage-Used": "37",
      "X-Usage-Limit": "100",
      "X-Usage-Reset": "2026-10-12T00:00:00Z",
    });
    const r = await searchSoldComps(camera, NOW);
    expect(r.usage).toEqual({ used: 37, limit: 100, resetAt: "2026-10-12T00:00:00Z" });
  });

  it("leaves usage out when the limit header is missing", async () => {
    answer(200, { items: [] }, { "X-Usage-Used": "37" });
    const r = await searchSoldComps(camera, NOW);
    expect(r.usage).toBeUndefined();
    expect(r.ok).toBe(false);
    expect(r.checkedAt).toBe(NOW.toISOString());
  });

  const failures: [string, number, unknown, RegExp, number][] = [
    ["a rejected key", 401, { error: "Invalid API key" }, /rejected the API key/, 502],
    [
      "the monthly limit",
      429,
      { code: "quota_exceeded", error: "Monthly quota exceeded", reset_at: "2026-10-12T00:00:00Z", used: 100, limit: 100 },
      /monthly limit reached \(resets Oct 12\)/,
      429,
    ],
    ["the per-minute limit", 429, { code: "rate_limited", error: "Slow down", retry_after: 20 }, /busy, try again shortly/, 503],
    ["a blocked scrape", 502, { error: "eBay challenge" }, /busy, try again shortly/, 503],
    ["bad parameters", 400, { error: "keyword is required" }, /couldn't run this search: keyword is required/, 502],
  ];
  it.each(failures)("explains %s without retrying or leaking the key", async (_name, status, body, message, ours) => {
    answer(status, body);
    const error = await searchSoldComps(camera, NOW).catch((e) => e);
    expect(error).toBeInstanceOf(SoldCompsError);
    expect(error.message).toMatch(message);
    expect(error.status).toBe(ours);
    expect(calls).toHaveLength(1);
    expect(error.message).not.toContain(KEY);
    const logged = vi.mocked(console.warn).mock.calls.flat().join(" ");
    expect(logged).not.toContain(KEY);
  });

  it("explains a network failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new TypeError("fetch failed");
    }));
    const error = await searchSoldComps(camera, NOW).catch((e) => e);
    expect(error).toBeInstanceOf(SoldCompsError);
    expect(error.message).toMatch(/busy, try again shortly/);
  });

  describe("on another marketplace", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.resetModules();
    });
    async function onMarketplace(id: string, currency: string) {
      vi.stubEnv("EBAY_MARKETPLACE_ID", id);
      vi.stubEnv("EBAY_CURRENCY", currency);
      vi.resetModules();
      return import("@/lib/services/sold-comps");
    }

    it("searches that marketplace's site and keeps its listings", async () => {
      const uk = await onMarketplace("EBAY_GB", "GBP");
      answer(200, {
        items: [
          sale("1", { url: "https://www.ebay.co.uk/itm/1", soldCurrency: "GBP", shippingCurrency: "GBP" }),
          sale("2", { soldCurrency: "USD" }),
        ],
      });
      const r = await uk.searchSoldComps(camera, NOW);
      expect(calls[0].url.searchParams.get("ebaySite")).toBe("ebay.co.uk");
      expect(r.sources.map((s) => s.id)).toEqual(["1"]);
      expect(r.count).toBe(1);
    });

    it("stays off, without searching, where SoldComps has no site", async () => {
      const pl = await onMarketplace("EBAY_PL", "PLN");
      answer(200, { items: [] });
      expect(pl.soldCompsConfigured()).toBe(false);
      await expect(pl.searchSoldComps(camera, NOW)).rejects.toThrow(/doesn't cover this eBay marketplace \(EBAY_PL\)/);
      expect(calls).toHaveLength(0);
    });
  });

  it("refuses to search without a key", async () => {
    delete process.env.SOLDCOMPS_API_KEY;
    answer(200, { items: [] });
    await expect(searchSoldComps(camera, NOW)).rejects.toThrow(/SOLDCOMPS_API_KEY/);
    expect(calls).toHaveLength(0);
  });
});
