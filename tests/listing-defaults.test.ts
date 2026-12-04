import { expect, it } from "vitest";
import { applyListingDefaults, applyWriterConditionDefault } from "@/lib/listing-defaults";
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
  applyListingDefaults(l, meta, new Set([2990, 3000]));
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
  applyListingDefaults(l, meta, new Set([1000, 2990]));
  expect(l.item_specifics?.["Size Type"]).toBe("Petite");
  expect(l.ebay_condition).toBe("NEW");
  expect(l.condition).toBe("NEW_WITH_TAGS");
});
it("does not relabel Good as Excellent or add unsupported size types", () => {
  const l: ListingResult = { title: "Item", description: "" };
  applyListingDefaults(l, [], new Set([3000]));
  expect(l.ebay_condition).toBeUndefined();
  expect(l.item_specifics).toBeUndefined();
});
it("keeps a grade the seller chose, and for-parts items, out of the Excellent default", () => {
  for (const condition of ["GOOD", "FOR_PARTS_OR_NOT_WORKING"]) {
    const l: ListingResult = { title: "Shirt", description: "", condition };
    applyListingDefaults(l, meta, new Set([2990, 3000, 7000]));
    expect(l.ebay_condition).toBeUndefined();
    expect(l.condition).toBe(condition);
  }
});
it("starts written listings at Pre-owned Excellent without noting a lower AI grade", () => {
  const graded: ListingResult = { title: "Shirt", description: "", condition: "GOOD", condition_notes: "Pilling on cuffs." };
  applyWriterConditionDefault(graded);
  expect(graded.condition).toBe("EXCELLENT");
  expect(graded.condition_notes).toBe("Pilling on cuffs.");

  const noNotes: ListingResult = { title: "Shirt", description: "", condition: "FAIR" };
  applyWriterConditionDefault(noNotes);
  expect(noNotes).toEqual({ title: "Shirt", description: "", condition: "EXCELLENT" });

  const excellent: ListingResult = { title: "Shirt", description: "", condition: "EXCELLENT" };
  applyWriterConditionDefault(excellent);
  expect(excellent).toEqual({ title: "Shirt", description: "", condition: "EXCELLENT" });

  const broken: ListingResult = { title: "Radio", description: "", condition: "FOR_PARTS_OR_NOT_WORKING" };
  applyWriterConditionDefault(broken);
  expect(broken.condition).toBe("FOR_PARTS_OR_NOT_WORKING");
});
