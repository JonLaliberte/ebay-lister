import type { ListingResult } from "./types";
import type { AspectMeta } from "./ebay/taxonomy";

// Seller-requested defaults, not facts inferred from the photos. Apply only
// to empty fields while preparing the draft, never during publication.
export function applyListingDefaults(
  listing: ListingResult,
  meta: AspectMeta[],
  acceptedIds: Set<number>,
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
  // 2990 is Pre-owned Excellent. 3000 must not be used as a substitute:
  // in these clothing categories it means Pre-owned Good. Only the default
  // grade maps here: a grade the seller chose (or for parts) stays.
  if (
    !listing.ebay_condition &&
    acceptedIds.has(2990) &&
    (!listing.condition || listing.condition === "EXCELLENT")
  ) {
    listing.ebay_condition = "PRE_OWNED_EXCELLENT";
    listing.condition = "EXCELLENT";
  }
}

// Seller default: a written listing starts as Pre-owned Excellent. Only
// broken/not-working stays as the writer graded it. A lower cosmetic grade
// from the photos is dropped, not noted: condition notes are posted to eBay,
// and the seller adds condition notes through the AI instructions.
export function applyWriterConditionDefault(listing: ListingResult): void {
  if (listing.condition === "FOR_PARTS_OR_NOT_WORKING") return;
  listing.condition = "EXCELLENT";
}
