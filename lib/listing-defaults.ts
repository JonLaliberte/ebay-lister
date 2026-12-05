import type { ListingResult } from "./types";
import type { AspectMeta } from "./ebay/taxonomy";

// eBay condition values to try for a grade, best match first. The default
// (no grade, or Excellent) is the category's top used tier: Pre-owned
// Excellent (2990) in clothing, never 3000, which there means Pre-owned Good.
// A new grade never falls to a used one.
const EXCELLENT_VALUES = [
  "PRE_OWNED_EXCELLENT",
  "USED_EXCELLENT",
  "LIKE_NEW",
  "USED_VERY_GOOD",
];
const GRADE_VALUES: Record<string, string[]> = {
  EXCELLENT: EXCELLENT_VALUES,
  NEW_WITH_TAGS: ["NEW"],
  NEW_NO_TAGS: ["NEW_OTHER"],
  NEW_WITH_DEFECTS: ["NEW_WITH_DEFECTS", "NEW_OTHER"],
  FOR_PARTS_OR_NOT_WORKING: ["FOR_PARTS_OR_NOT_WORKING"],
};

// The eBay condition for a grade, or "" when the category accepts none of
// its values. A lower used grade the seller picked (Very good, Good, Fair)
// has no automatic value: the seller chooses its eBay condition.
export function defaultEbayCondition(
  grade: string | undefined,
  accepted: string[],
): string {
  // In clothing (2990/3010 accepted), 3000 means Pre-owned Good.
  const apparel = accepted.some((v) => v === "PRE_OWNED_EXCELLENT" || v === "PRE_OWNED_FAIR");
  const wanted = (GRADE_VALUES[grade || "EXCELLENT"] ?? []).filter(
    (v) => !(apparel && v === "USED_EXCELLENT"),
  );
  return wanted.find((v) => accepted.includes(v)) ?? "";
}

// Seller-requested defaults, not facts inferred from the photos. Apply only
// to empty fields while preparing the draft, never during publication.
export function applyListingDefaults(
  listing: ListingResult,
  meta: AspectMeta[],
  acceptedConditions: string[],
): void {
  const sizeType = meta.find((a) => a.name === "Size Type");
  if (
    !listing.item_specifics?.["Size Type"]?.trim() &&
    sizeType &&
    (sizeType.mode === "FREE_TEXT" || sizeType.values.includes("Regular"))
  ) {
    listing.item_specifics = {
      ...listing.item_specifics,
      "Size Type": "Regular",
    };
    if (listing.evidence) {
      listing.evidence = { ...listing.evidence };
      delete listing.evidence["Size Type"];
    }
    if (listing.estimates) {
      listing.estimates = { ...listing.estimates };
      delete listing.estimates["Size Type"];
    }
  }
  if (!listing.ebay_condition) {
    const ebayCondition = defaultEbayCondition(listing.condition, acceptedConditions);
    if (ebayCondition) {
      listing.ebay_condition = ebayCondition;
      listing.condition ||= "EXCELLENT";
    }
  }
}

// Seller default: a written listing starts as Pre-owned Excellent. The writer
// may only move it to new (retail tags attached, or factory sealed), new with
// defects (sealed in damaged packaging) or for parts. A lower cosmetic grade
// from the photos is dropped, not noted: condition notes are posted to eBay,
// and the seller adds condition notes through the AI instructions.
const WRITER_GRADES = new Set([
  "NEW_WITH_TAGS",
  "NEW_WITH_DEFECTS",
  "FOR_PARTS_OR_NOT_WORKING",
]);

export function applyWriterConditionDefault(listing: ListingResult): void {
  if (listing.condition && WRITER_GRADES.has(listing.condition)) return;
  listing.condition = "EXCELLENT";
}
