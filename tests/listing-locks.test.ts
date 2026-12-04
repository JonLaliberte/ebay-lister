import { describe, expect, it } from "vitest";
import {
  LOCK_KEY_PATTERN,
  applyLocks,
  describeLocks,
  snapshotLocks,
  specificLock,
} from "@/lib/listing-locks";
import type { ListingResult } from "@/lib/types";

const seller: ListingResult = {
  title: "Nike Air Max 90 Mens 10 White",
  description: "Worn twice.",
  brand: "Nike",
  size: "10",
  condition: "GOOD",
  ebay_condition: "USED_GOOD",
  category: "mens_shoes",
  category_id: "15709",
  suggested_price: 80,
  item_specifics: { Brand: "Nike", Size: "10", Color: "White", Model: "Air Max 90" },
};

const ai: ListingResult = {
  title: "Athletic Sneakers White",
  description: "White sneakers.",
  brand: "Unbranded",
  condition: "EXCELLENT",
  category: "womens_shoes",
  suggested_price: 40,
  item_specifics: { Brand: "Unbranded", Color: "Off White", Style: "Sneaker" },
  evidence: { Brand: [1], Color: [2] },
  estimates: { Color: 70 },
};

describe("listing locks", () => {
  it("accepts known fields and specifics only", () => {
    for (const key of ["title", "suggested_price", "category", specificLock("Upper Material")])
      expect(LOCK_KEY_PATTERN.test(key)).toBe(true);
    for (const key of ["listing", "titles", "specific:", "sku"])
      expect(LOCK_KEY_PATTERN.test(key)).toBe(false);
  });

  it("keeps locked values over a rewrite and leaves the rest to the AI", () => {
    const locks = snapshotLocks(
      ["title", "brand", "condition", "category", specificLock("Color"), specificLock("Model")],
      seller,
      {},
    );
    const out = applyLocks(ai, locks);
    expect(out.title).toBe(seller.title);
    expect(out.brand).toBe("Nike");
    expect(out.item_specifics).toEqual({
      Brand: "Nike",
      Color: "White",
      Style: "Sneaker",
      Model: "Air Max 90",
    });
    expect(out.condition).toBe("GOOD");
    expect(out.ebay_condition).toBe("USED_GOOD");
    expect(out.category).toBe("mens_shoes");
    expect(out.category_id).toBe("15709");
    // Not locked: the AI's values.
    expect(out.description).toBe("White sneakers.");
    expect(out.suggested_price).toBe(40);
    // Seller-confirmed values carry no AI evidence or estimate.
    expect(out.evidence).toEqual({});
    expect(out.estimates).toEqual({});
  });

  it("removes a specific locked as empty", () => {
    const locks = snapshotLocks([specificLock("Style")], seller, {});
    expect(applyLocks(ai, locks).item_specifics).not.toHaveProperty("Style");
  });

  it("keeps earlier values when there is no listing to read", () => {
    const locks = snapshotLocks(["brand"], seller, {});
    expect(snapshotLocks(["brand", "title"], null, locks)).toEqual({ brand: "Nike" });
  });

  it("describes locked values for the prompt", () => {
    const text = describeLocks(snapshotLocks(["brand", "condition", specificLock("Model"), "size"], { ...seller, size: "" }, {}));
    expect(text).toBe("- Brand: Nike\n- Condition: GOOD / eBay USED_GOOD\n- Model: Air Max 90");
  });
});
