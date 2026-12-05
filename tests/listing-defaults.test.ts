import { expect, it } from "vitest";
import {
  applyListingDefaults,
  applyWriterConditionDefault,
  defaultEbayCondition,
} from "@/lib/listing-defaults";
import type { ListingResult } from "@/lib/types";
import type { AspectMeta } from "@/lib/ebay/taxonomy";
const meta: AspectMeta[] = [
  {
    name: "Size Type",
    values: ["Regular", "Petite"],
    mode: "SELECTION_ONLY",
    required: true,
    usage: "REQUIRED",
    cardinality: "SINGLE",
  },
];
it("fills the seller's Regular and exact Pre-owned Excellent defaults", () => {
  const l: ListingResult = {
    title: "Shirt",
    description: "",
    condition: "EXCELLENT",
    evidence: { "Size Type": [1] },
  };
  applyListingDefaults(l, meta, ["PRE_OWNED_EXCELLENT", "USED_EXCELLENT"]);
  expect(l.item_specifics?.["Size Type"]).toBe("Regular");
  expect(l.ebay_condition).toBe("PRE_OWNED_EXCELLENT");
  expect(l.condition).toBe("EXCELLENT");
  expect(l.evidence?.["Size Type"]).toBeUndefined();
});
it("preserves a seller's alternate size and new-condition choice on repeated preparation", () => {
  const l: ListingResult = {
    title: "Shirt",
    description: "",
    item_specifics: { "Size Type": "Petite" },
    ebay_condition: "NEW",
    condition: "NEW_WITH_TAGS",
  };
  applyListingDefaults(l, meta, ["NEW", "PRE_OWNED_EXCELLENT"]);
  expect(l.item_specifics?.["Size Type"]).toBe("Petite");
  expect(l.ebay_condition).toBe("NEW");
  expect(l.condition).toBe("NEW_WITH_TAGS");
});
it("defaults non-apparel categories to their closest Excellent condition", () => {
  const l: ListingResult = { title: "Plush", description: "" };
  applyListingDefaults(l, [], ["NEW", "USED_EXCELLENT"]);
  expect(l.ebay_condition).toBe("USED_EXCELLENT");
  expect(l.condition).toBe("EXCELLENT");
  expect(l.item_specifics).toBeUndefined();
});
it("leaves a lower grade the seller chose for the seller to map", () => {
  for (const condition of ["VERY_GOOD", "GOOD", "FAIR"]) {
    const l: ListingResult = { title: "Shirt", description: "", condition };
    applyListingDefaults(l, meta, ["PRE_OWNED_EXCELLENT", "USED_EXCELLENT", "PRE_OWNED_FAIR"]);
    expect(l.ebay_condition).toBeUndefined();
    expect(l.condition).toBe(condition);
  }
});
it.each([
  ["NEW_WITH_TAGS", ["NEW", "NEW_OTHER", "USED_EXCELLENT"], "NEW"],
  ["NEW_NO_TAGS", ["NEW", "NEW_OTHER", "USED_EXCELLENT"], "NEW_OTHER"],
  ["NEW_WITH_DEFECTS", ["NEW", "NEW_WITH_DEFECTS"], "NEW_WITH_DEFECTS"],
  ["NEW_WITH_DEFECTS", ["NEW", "NEW_OTHER"], "NEW_OTHER"],
  ["NEW_WITH_DEFECTS", ["NEW", "USED_EXCELLENT"], ""],
  ["EXCELLENT", ["PRE_OWNED_EXCELLENT", "USED_EXCELLENT"], "PRE_OWNED_EXCELLENT"],
  // Clothing without 2990: 3000 there is Pre-owned Good, never the default.
  ["EXCELLENT", ["USED_EXCELLENT", "PRE_OWNED_FAIR"], ""],
  [undefined, ["LIKE_NEW", "USED_VERY_GOOD"], "LIKE_NEW"],
  ["GOOD", ["USED_EXCELLENT", "USED_GOOD"], ""],
  ["FOR_PARTS_OR_NOT_WORKING", ["USED_EXCELLENT", "FOR_PARTS_OR_NOT_WORKING"], "FOR_PARTS_OR_NOT_WORKING"],
  ["FOR_PARTS_OR_NOT_WORKING", ["USED_EXCELLENT"], ""],
] as [string | undefined, string[], string][])(
  "maps grade %s with accepted %j to %s",
  (grade, accepted, expected) => {
    expect(defaultEbayCondition(grade, accepted)).toBe(expected);
  },
);
it("keeps a new grade when applying the default", () => {
  const l: ListingResult = { title: "Boxed figure", description: "", condition: "NEW_WITH_DEFECTS" };
  applyListingDefaults(l, [], ["NEW", "NEW_WITH_DEFECTS", "USED_EXCELLENT"]);
  expect(l.ebay_condition).toBe("NEW_WITH_DEFECTS");
  expect(l.condition).toBe("NEW_WITH_DEFECTS");
});
it("starts written listings at Pre-owned Excellent unless the photos show new or broken", () => {
  const graded: ListingResult = { title: "Shirt", description: "", condition: "GOOD", condition_notes: "Pilling on cuffs." };
  applyWriterConditionDefault(graded);
  expect(graded.condition).toBe("EXCELLENT");
  expect(graded.condition_notes).toBe("Pilling on cuffs.");

  const noGrade: ListingResult = { title: "Shirt", description: "" };
  applyWriterConditionDefault(noGrade);
  expect(noGrade).toEqual({ title: "Shirt", description: "", condition: "EXCELLENT" });

  for (const condition of ["NEW_WITH_TAGS", "NEW_WITH_DEFECTS", "FOR_PARTS_OR_NOT_WORKING"]) {
    const l: ListingResult = { title: "Item", description: "", condition };
    applyWriterConditionDefault(l);
    expect(l.condition).toBe(condition);
  }
});
