import { rewriteGrade } from "@/lib/condition-grade";
import type { ListingResult } from "@/lib/types";

// The listing fields "Rewrite with comps" writes from, shared by the server
// (what it sends the model) and the page (which applies a rewrite only while
// these still match, so text written for an old size, condition or title is
// never paired with newer values). condition_notes stay out: they are the
// writer's uncertain observations for the seller, not buyer-facing facts.
export function rewriteInputs(listing: ListingResult) {
  return {
    title: listing.title,
    description: listing.description,
    brand: listing.brand,
    item_type: listing.item_type,
    category: listing.category,
    size: listing.size,
    color: listing.color,
    material: listing.material,
    condition: listing.ebay_condition || listing.condition,
    // The seller's grade (Excellent … Fair) for a used condition. Where eBay's
    // only used condition is a plain "Used", this is the only word on wear
    // (lib/condition-grade.ts).
    grade: rewriteGrade(listing),
    item_specifics: listing.item_specifics,
    key_features: listing.key_features,
    search_terms: listing.search_terms,
  };
}

export type RewriteInputs = ReturnType<typeof rewriteInputs>;

// Key order and absent-vs-undefined fields don't count as a change.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}

export function sameRewriteInputs(a: RewriteInputs, b: RewriteInputs): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}
