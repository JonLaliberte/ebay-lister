import { expect, it } from "vitest";
import { buildEbaySearchLinks } from "@/lib/ebay/search-links";

it("uses the comps keywords, category, and condition in both search links", () => {
  const links = buildEbaySearchLinks({
    title: "Camera with carrying case",
    description: "",
    brand: "Hasselblad & Co.",
    item_specifics: { Model: "X2D 100C" },
    category_id: "31388",
    condition: "GOOD",
    ebay_condition: "NEW_OTHER",
  }, "EBAY_GB");

  const active = new URL(links!.active);
  const sold = new URL(links!.sold);
  const filters = {
    _nkw: "Hasselblad & Co. X2D 100C",
    _sacat: "31388",
    LH_ItemCondition: "3",
  };

  expect(active.origin + active.pathname).toBe("https://www.ebay.co.uk/sch/i.html");
  expect(sold.origin + sold.pathname).toBe(active.origin + active.pathname);
  expect(Object.fromEntries(active.searchParams)).toEqual(filters);
  expect(Object.fromEntries(sold.searchParams)).toEqual({
    ...filters,
    LH_Sold: "1",
    LH_Complete: "1",
  });
});

it("uses the listing's condition when there is no eBay condition", () => {
  const links = buildEbaySearchLinks({ title: "History book", description: "", condition: "GOOD" });
  expect(new URL(links!.active).searchParams.get("LH_ItemCondition")).toBe("4");
  expect(new URL(links!.sold).searchParams.get("LH_ItemCondition")).toBe("4");
});

it.each([
  ["EBAY_US", "www.ebay.com"],
  ["EBAY_DE", "www.ebay.de"],
  ["EBAY_PL", "www.ebay.pl"],
  ["EBAY_BE", "www.benl.ebay.be"],
  ["EBAY_UNKNOWN", "www.ebay.com"],
])("uses the search site for %s on both links", (marketplaceId, hostname) => {
  const links = buildEbaySearchLinks({
    title: "Film camera",
    description: "",
    category_id: "15230",
  }, marketplaceId);
  for (const href of [links!.active, links!.sold]) {
    const url = new URL(href);
    expect(url.hostname).toBe(hostname);
    expect(url.searchParams.get("_sacat")).toBe("15230");
  }
});

it("omits missing filters and uses the title when the comps query is empty", () => {
  const links = buildEbaySearchLinks({
    title: "Vintage jacket",
    description: "",
    category: "mens_jackets",
  });
  const active = new URL(links!.active);
  expect(active.origin).toBe("https://www.ebay.com");
  expect(Object.fromEntries(active.searchParams)).toEqual({ _nkw: "Vintage jacket" });
});

it("omits both links when the title is blank", () => {
  expect(buildEbaySearchLinks({ title: "  ", description: "", brand: "Canon" })).toBeNull();
});
