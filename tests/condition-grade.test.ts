import { describe, expect, it } from "vitest";
import {
  ebayConditionPatch,
  gradeValue,
  labelConditions,
  needsGrade,
  rewriteGrade,
  showsGrade,
} from "@/lib/condition-grade";

// Film cameras: one used option. Phones: several used tiers.
const SINGLE_USED = [
  { value: "NEW" },
  { value: "NEW_OTHER" },
  { value: "USED_EXCELLENT" },
  { value: "FOR_PARTS_OR_NOT_WORKING" },
];
const TIERED = [
  { value: "NEW" },
  { value: "USED_EXCELLENT" },
  { value: "USED_VERY_GOOD" },
  { value: "USED_GOOD" },
  { value: "FOR_PARTS_OR_NOT_WORKING" },
];

describe("condition grade", () => {
  it("needs a grade only when the category has a single used condition", () => {
    expect(needsGrade(SINGLE_USED)).toBe(true);
    expect(needsGrade(TIERED)).toBe(false);
    expect(needsGrade([{ value: "NEW" }])).toBe(false);
    expect(needsGrade([{ value: "PRE_OWNED_EXCELLENT" }, { value: "PRE_OWNED_FAIR" }])).toBe(false);
  });

  it("calls eBay's 3000 plain Used where it is the only used condition, and keeps every used tier elsewhere", () => {
    const labels = (cs: { value: string }[]) =>
      labelConditions(cs.map((c) => ({ ...c, label: `eBay ${c.value}` }))).map((c) => c.label);
    expect(labels(SINGLE_USED)).toEqual([
      "eBay NEW",
      "eBay NEW_OTHER",
      "Used (3000)",
      "eBay FOR_PARTS_OR_NOT_WORKING",
    ]);
    expect(labels(TIERED)).toEqual(TIERED.map((c) => `eBay ${c.value}`));
  });

  it("shows the Grade select only while that used condition is chosen", () => {
    expect(showsGrade("USED_EXCELLENT", SINGLE_USED)).toBe(true);
    expect(showsGrade("NEW", SINGLE_USED)).toBe(false);
    expect(showsGrade("", SINGLE_USED)).toBe(false);
    expect(showsGrade("USED_GOOD", TIERED)).toBe(false);
  });

  it("keeps the seller's grade when the single used option is picked", () => {
    expect(ebayConditionPatch("USED_EXCELLENT", { condition: "FAIR" }, SINGLE_USED)).toEqual({
      ebay_condition: "USED_EXCELLENT",
      condition: "FAIR",
    });
    // Coming from new or for-parts, used starts at Good, as before.
    expect(ebayConditionPatch("USED_EXCELLENT", { condition: "NEW_WITH_TAGS" }, SINGLE_USED)).toEqual({
      ebay_condition: "USED_EXCELLENT",
      condition: "GOOD",
    });
  });

  it("uses Good for apparel 3000 when reselecting it in the editor", () => {
    const choices = ["PRE_OWNED_EXCELLENT", "USED_EXCELLENT", "PRE_OWNED_FAIR"].map(value => ({ value }));
    expect(ebayConditionPatch("USED_EXCELLENT", { condition: "EXCELLENT" }, choices).condition).toBe("GOOD");
  });

  it("derives a grade that matches eBay's condition elsewhere", () => {
    const grade = (value: string) => ebayConditionPatch(value, { condition: "GOOD" }, TIERED).condition;
    expect(grade("USED_EXCELLENT")).toBe("EXCELLENT");
    expect(grade("USED_VERY_GOOD")).toBe("VERY_GOOD");
    expect(grade("USED_ACCEPTABLE")).toBe("FAIR");
    expect(grade("PRE_OWNED_FAIR")).toBe("FAIR");
    expect(grade("LIKE_NEW")).toBe("EXCELLENT");
    expect(grade("NEW_OTHER")).toBe("NEW_NO_TAGS");
    expect(ebayConditionPatch("NEW", { condition: "FAIR" }, TIERED).condition).toBe("NEW_WITH_TAGS");
    expect(ebayConditionPatch("NEW_WITH_DEFECTS", {}, TIERED).condition).toBe("NEW_WITH_DEFECTS");
    expect(ebayConditionPatch("FOR_PARTS_OR_NOT_WORKING", { condition: "GOOD" }, SINGLE_USED).condition).toBe(
      "FOR_PARTS_OR_NOT_WORKING",
    );
  });

  it("gives rewrites the grade only beside a used condition", () => {
    expect(rewriteGrade({ ebay_condition: "USED_EXCELLENT", condition: "FAIR" })).toBe("FAIR");
    expect(rewriteGrade({ ebay_condition: "NEW_OTHER", condition: "NEW_WITH_TAGS" })).toBeUndefined();
    expect(rewriteGrade({ ebay_condition: "FOR_PARTS_OR_NOT_WORKING", condition: "GOOD" })).toBeUndefined();
    expect(rewriteGrade({ ebay_condition: "", condition: "GOOD" })).toBeUndefined();
  });

  it("shows Good for a grade that isn't a used one", () => {
    expect(gradeValue("VERY_GOOD")).toBe("VERY_GOOD");
    expect(gradeValue("NEW_WITH_TAGS")).toBe("GOOD");
    expect(gradeValue(undefined)).toBe("GOOD");
  });
});
