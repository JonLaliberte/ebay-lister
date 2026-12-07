import { describe, expect, it } from "vitest";
import { rewriteInputs, sameRewriteInputs } from "@/lib/rewrite-inputs";
import type { ListingResult } from "@/lib/types";

const listing: ListingResult = {
  title: "Levi's 501 Jeans",
  description: "Blue denim.",
  size: "32x30",
  condition: "GOOD",
  ebay_condition: "USED_EXCELLENT",
  item_specifics: { Brand: "Levi's", Size: "32x30" },
  condition_notes: "Check the hem",
  suggested_price: 40,
};

describe("rewrite inputs", () => {
  it("ignores key order, undefined fields and fields the rewrite doesn't use", () => {
    const sent = JSON.parse(JSON.stringify(rewriteInputs(listing)));
    const reordered: ListingResult = {
      ...listing,
      item_specifics: { Size: "32x30", Brand: "Levi's" },
      brand: undefined,
      suggested_price: 55,
      condition_notes: "Changed",
    };
    expect(sameRewriteInputs(rewriteInputs(reordered), sent)).toBe(true);
  });

  it("notices a changed size, condition, specific or text", () => {
    const sent = rewriteInputs(listing);
    for (const change of [
      { size: "34x30" },
      { ebay_condition: "", condition: "FAIR" },
      { condition: "FAIR" }, // the Grade select: eBay's single "Used" stays
      { item_specifics: { Brand: "Levi's", Size: "32x30", Color: "Blue" } },
      { title: "Levi's 501 Jeans Blue" },
      { description: "Blue denim. Small mark." },
    ])
      expect(sameRewriteInputs(rewriteInputs({ ...listing, ...change }), sent)).toBe(false);
  });

  it("leaves the seller-review notes out", () => {
    expect(JSON.stringify(rewriteInputs(listing))).not.toContain("Check the hem");
  });
});
