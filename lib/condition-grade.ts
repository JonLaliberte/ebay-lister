import type { ListingResult } from "./types";

// The listing editor has one Condition control. Before the category is
// prepared it picks the generic grade (`condition`, lib/format.ts CONDITIONS);
// after, it picks one of eBay's conditions for the category (`ebay_condition`)
// and the grade follows it, as the separate eBay condition select did.
//
// Some categories accept a single used condition ("Used" for film cameras),
// which says nothing about how worn the item is. There the editor shows a
// small Grade select next to Condition, so the grade the writer, rewrites and
// comps use can still be set.

// eBay condition enums that mean a pre-owned item (lib/ebay/publish.ts CONDITION_ID_ENUM).
const USED_EBAY_CONDITIONS = new Set([
  "LIKE_NEW",
  "PRE_OWNED_EXCELLENT",
  "USED_EXCELLENT",
  "USED_VERY_GOOD",
  "USED_GOOD",
  "USED_ACCEPTABLE",
  "PRE_OWNED_FAIR",
]);

// The generic used grades, best first (values from lib/format.ts CONDITIONS).
export const USED_GRADES = [
  { value: "EXCELLENT", label: "Excellent" },
  { value: "VERY_GOOD", label: "Very good" },
  { value: "GOOD", label: "Good" },
  { value: "FAIR", label: "Fair" },
] as const;
const USED_GRADE_VALUES = new Set<string>(USED_GRADES.map((g) => g.value));

export function isUsedEbayCondition(value: string | undefined): boolean {
  return USED_EBAY_CONDITIONS.has(value ?? "");
}

// True when the category accepts exactly one used condition: its grade then
// needs the Grade select.
export function needsGrade(conditions: { value: string }[]): boolean {
  return conditions.filter((c) => isUsedEbayCondition(c.value)).length === 1;
}

// eBay's conditions as the app shows them. eBay's 3000 is named USED_EXCELLENT
// but is plain "Used" where it is the only used option, so it isn't shown as a
// grade there (the Grade select has the grade). Applied when shown, not when
// prepared, so listings prepared earlier get it too.
export function labelConditions<T extends { value: string; label: string }>(conditions: T[]): T[] {
  if (!needsGrade(conditions)) return conditions;
  return conditions.map((c) => (c.value === "USED_EXCELLENT" ? { ...c, label: "Used (3000)" } : c));
}

// The generic grade each eBay condition means where the category has used
// tiers. "USED_EXCELLENT" (eBay's 3000) is "Used - Excellent" there, and
// the plain "Used" where it is the only used option.
const GRADE_FOR_EBAY: Record<string, string> = {
  NEW: "NEW_WITH_TAGS",
  NEW_OTHER: "NEW_NO_TAGS",
  NEW_WITH_DEFECTS: "NEW_WITH_DEFECTS",
  LIKE_NEW: "EXCELLENT",
  PRE_OWNED_EXCELLENT: "EXCELLENT",
  USED_EXCELLENT: "EXCELLENT",
  USED_VERY_GOOD: "VERY_GOOD",
  USED_GOOD: "GOOD",
  USED_ACCEPTABLE: "FAIR",
  PRE_OWNED_FAIR: "FAIR",
  FOR_PARTS_OR_NOT_WORKING: "FOR_PARTS_OR_NOT_WORKING",
};

// The grade an eBay condition implies, so the two never disagree. With a
// single used option, which says nothing about wear, a used grade already
// chosen is kept (the Grade select changes it), else Good.
export function gradeForEbayCondition(
  value: string,
  current: string | undefined,
  singleUsed: boolean,
): string {
  if (singleUsed && isUsedEbayCondition(value))
    return USED_GRADE_VALUES.has(current ?? "") ? current! : "GOOD";
  return GRADE_FOR_EBAY[value] ?? (value.startsWith("NEW") ? "NEW_WITH_TAGS" : "GOOD");
}

// The grade Rewrite with comps gets besides eBay's condition: only for a
// used condition, where it says how worn the item is. A new or for-parts
// condition already says all there is.
export function rewriteGrade(
  listing: Pick<ListingResult, "condition" | "ebay_condition">,
): string | undefined {
  return isUsedEbayCondition(listing.ebay_condition) && USED_GRADE_VALUES.has(listing.condition ?? "")
    ? listing.condition
    : undefined;
}

// The edit for picking an eBay condition in the Condition control.
export function ebayConditionPatch(
  value: string,
  listing: Pick<ListingResult, "condition">,
  conditions: { value: string }[],
): Pick<ListingResult, "condition" | "ebay_condition"> {
  const apparelGood = value === "USED_EXCELLENT" &&
    conditions.some((c) => c.value === "PRE_OWNED_EXCELLENT" || c.value === "PRE_OWNED_FAIR");
  return {
    ebay_condition: value,
    condition: apparelGood ? "GOOD" : gradeForEbayCondition(value, listing.condition, needsGrade(conditions)),
  };
}

// Whether the Grade select shows: a single used option, and it is chosen.
export function showsGrade(
  ebayCondition: string | undefined,
  conditions: { value: string }[],
): boolean {
  return needsGrade(conditions) && isUsedEbayCondition(ebayCondition);
}

// The Grade select's value: the listing's used grade, or Good (what picking
// the used option sets) when the grade isn't a used one.
export function gradeValue(condition: string | undefined): string {
  return USED_GRADE_VALUES.has(condition ?? "") ? condition! : "GOOD";
}
