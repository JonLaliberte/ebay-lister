import { describe, expect, it } from "vitest";
import {
  DEFAULT_INDEX_QUERY,
  canDelete,
  conditionText,
  countByStatus,
  indexQueryString,
  listingPrice,
  listingStatus,
  marketplaceChips,
  matchesSearch,
  parseIndexQuery,
  sortListings,
  statusDetail,
} from "@/lib/listing-status";
import type { ItemStage } from "@/lib/item-stage";
import type { ItemView, ListingResult } from "@/lib/types";

const listing = (over: Partial<ListingResult> = {}): ListingResult => ({
  title: "Patagonia Better Sweater",
  description: "Warm.",
  suggested_price: 68,
  brand: "Patagonia",
  ...over,
});
const item = (id: string, stage: ItemStage, over: Partial<ItemView> = {}): ItemView => ({
  id,
  sku: `Personal-${id}`,
  name: `name-${id}`,
  photoIds: ["p"],
  status: "done",
  stage,
  uploadId: "u1",
  locationNote: "",
  revision: 0,
  updatedAt: "2026-09-26T10:00:00.000Z",
  ...over,
});

describe("listingStatus", () => {
  it("maps each stage to one owner-facing status", () => {
    expect(listingStatus(item("1", "grouped"))).toBe("review");
    expect(listingStatus(item("1", "writing"))).toBe("writing");
    expect(listingStatus(item("1", "write_error"))).toBe("attention");
    expect(listingStatus(item("1", "ready"), [])).toBe("ready");
    expect(listingStatus(item("1", "ready"), ["Add a size"])).toBe("attention");
    expect(listingStatus(item("1", "posting"))).toBe("posting");
    expect(listingStatus(item("1", "post_error"))).toBe("attention");
    expect(listingStatus(item("1", "posted"))).toBe("posted");
  });

  it("counts every listing under All and its own status", () => {
    const items = [item("1", "grouped"), item("2", "ready"), item("3", "ready"), item("4", "posted")];
    const counts = countByStatus(items, (i) => (i.id === "3" ? ["Add a size"] : []));
    expect(counts).toEqual({ all: 4, review: 1, writing: 0, attention: 1, ready: 1, posting: 0, posted: 1 });
  });
});

describe("statusDetail", () => {
  it("explains what the owner has to do", () => {
    expect(statusDetail(item("1", "grouped"))).toBe("Confirm the photos to write this listing.");
    expect(statusDetail(item("1", "grouped", { photoIds: [] }))).toBe("Add photos to this listing.");
    expect(statusDetail(item("1", "write_error", { error: "Model refused" }))).toBe("Model refused");
    expect(statusDetail(item("1", "post_error", { postError: "Bad category" }))).toBe("Bad category");
    expect(statusDetail(item("1", "ready"), ["Add a size"])).toBe("Add a size");
    expect(statusDetail(item("1", "ready"), [])).toBeNull();
    expect(statusDetail(item("1", "posted"))).toBeNull();
  });

  it("points at Settings when posting waits for eBay", () => {
    expect(statusDetail(item("1", "posting", { postError: "Connect eBay to post" }))).toBe(
      "Connect eBay in Settings to post.",
    );
  });
});

describe("marketplaceChips", () => {
  const texts = (i: ItemView, issues?: string[]) =>
    marketplaceChips(i, issues).map((c) => `${c.label} · ${c.text}`);

  it("shows eBay's state from the stage", () => {
    expect(texts(item("1", "grouped"))[0]).toBe("eBay · Draft");
    expect(texts(item("1", "ready"), [])[0]).toBe("eBay · Ready");
    expect(texts(item("1", "ready"), ["Add a size"])[0]).toBe("eBay · Draft");
    expect(texts(item("1", "posting"))[0]).toBe("eBay · Posting");
    expect(texts(item("1", "post_error"))[0]).toBe("eBay · Failed");
    expect(texts(item("1", "posted"))[0]).toBe("eBay · Live");
  });

  it("links a live eBay listing", () => {
    const [ebay] = marketplaceChips(item("1", "posted", { listingId: "1234" }));
    expect(ebay.href).toBe("https://www.ebay.com/itm/1234");
    expect(marketplaceChips(item("1", "posted"))[0].href).toBeUndefined();
  });

  it("shows Poshmark and Depop from cross-list progress", () => {
    const i = item("1", "posted", {
      crossList: { poshmark: { status: "listed", url: "https://poshmark.com/listing/x" }, depop: { status: "skipped" } },
    });
    const [, poshmark, depop] = marketplaceChips(i);
    expect(poshmark).toMatchObject({ label: "Poshmark", text: "Listed", state: "listed", href: "https://poshmark.com/listing/x" });
    expect(depop).toMatchObject({ label: "Depop", text: "Skipped", state: "skipped" });
    expect(texts(item("2", "posted")).slice(1)).toEqual(["Poshmark · Not listed", "Depop · Not listed"]);
  });
});

describe("helpers", () => {
  it("reads the listing price", () => {
    expect(listingPrice(item("1", "ready", { listing: listing({ suggested_price: "24.50" }) }))).toBe(24.5);
    expect(listingPrice(item("1", "ready", { listing: listing({ suggested_price: 0 }) }))).toBeNull();
    expect(listingPrice(item("1", "ready", { listing: listing({ suggested_price: "abc" }) }))).toBeNull();
    expect(listingPrice(item("1", "grouped"))).toBeNull();
  });

  it("shows the eBay condition when one is chosen, else the model's tier", () => {
    const preparation = {
      categoryId: "57988",
      categoryName: "Coats",
      aspects: [],
      conditions: [
        { value: "PRE_OWNED_EXCELLENT", label: "Pre-owned - Excellent" },
        { value: "USED_GOOD", label: "Used - Good" },
      ],
      expiresAt: 0,
      signature: "",
      issues: [],
    };
    const shown = (over: Partial<ListingResult>) =>
      conditionText(item("1", "ready", { preparation, listing: listing(over) }));
    expect(shown({ condition: "GOOD", ebay_condition: "PRE_OWNED_EXCELLENT" })).toBe("Pre-owned - Excellent");
    expect(shown({ condition: "GOOD", ebay_condition: "" })).toBe("Pre-owned · Good");
    expect(shown({ condition: "GOOD", ebay_condition: "NOT_OFFERED" })).toBe("Pre-owned · Good");
    expect(conditionText(item("1", "grouped"))).toBe("—");
  });

  it("never offers delete for posted or busy listings", () => {
    expect(canDelete({ stage: "grouped" })).toBe(true);
    expect(canDelete({ stage: "write_error" })).toBe(true);
    expect(canDelete({ stage: "ready" })).toBe(true);
    expect(canDelete({ stage: "post_error" })).toBe(true);
    expect(canDelete({ stage: "writing" })).toBe(false);
    expect(canDelete({ stage: "posting" })).toBe(false);
    expect(canDelete({ stage: "posted" })).toBe(false);
  });

  it("searches SKU, name, title, brand and location; every word must match", () => {
    const i = item("7", "ready", { listing: listing(), locationNote: "Shelf B" });
    expect(matchesSearch(i, "")).toBe(true);
    expect(matchesSearch(i, "personal-7")).toBe(true);
    expect(matchesSearch(i, "PATAGONIA sweater")).toBe(true);
    expect(matchesSearch(i, "shelf b")).toBe(true);
    expect(matchesSearch(i, "patagonia jeans")).toBe(false);
  });

  it("sorts by updated, SKU, price and title", () => {
    const a = item("2", "ready", { updatedAt: "2026-09-26T09:00:00.000Z", listing: listing({ title: "Beta", suggested_price: 10 }) });
    const b = item("10", "ready", { updatedAt: "2026-09-26T11:00:00.000Z", listing: listing({ title: "Alpha", suggested_price: 50 }) });
    const c = item("3", "grouped", { updatedAt: "2026-09-26T10:00:00.000Z", name: "Gamma" });
    const ids = (xs: ItemView[]) => xs.map((x) => x.id);
    expect(ids(sortListings([a, b, c], "updated"))).toEqual(["10", "3", "2"]);
    expect(ids(sortListings([a, b, c], "sku"))).toEqual(["2", "3", "10"]);
    expect(ids(sortListings([a, b, c], "price"))).toEqual(["10", "2", "3"]);
    expect(ids(sortListings([a, b, c], "title"))).toEqual(["10", "2", "3"]);
  });
});

describe("index query", () => {
  const params = (s: string) => new URLSearchParams(s);

  it("defaults, and ignores unknown values", () => {
    expect(parseIndexQuery(params(""))).toEqual(DEFAULT_INDEX_QUERY);
    expect(parseIndexQuery(params("status=sold&sort=nope&view=cards"))).toEqual(DEFAULT_INDEX_QUERY);
  });

  it("round-trips and leaves defaults out of the string", () => {
    const q = { status: "attention", q: "levi 501", sort: "price", view: "grid" } as const;
    expect(parseIndexQuery(params(indexQueryString(q)))).toEqual(q);
    expect(indexQueryString(DEFAULT_INDEX_QUERY)).toBe("");
    expect(indexQueryString({ ...DEFAULT_INDEX_QUERY, status: "ready" })).toBe("status=ready");
  });
});
