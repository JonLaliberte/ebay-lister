import { draftIssues } from "@/lib/client-review";
import { signReview } from "@/lib/review";
import type { ItemView, PreparedCategory } from "@/lib/types";

// Same lifetime lib/services/prepare.ts gives a new preparation, and inside the
// 24-hour window verifyReview accepts.
export const REVIEW_TTL_MS = 23 * 3_600_000;

// The signed receipt exists so a browser could not post a category it never
// prepared. The server now owns the stored preparation, so an item can sit in
// `ready` for days and still post. It gets a fresh receipt right before
// validation and publishing. The category facts are still checked against
// eBay's live metadata inside publishListing.
export function refreshPreparation(p: PreparedCategory, now = Date.now()): PreparedCategory {
  const expiresAt = now + REVIEW_TTL_MS;
  return { ...p, expiresAt, signature: signReview(p.categoryId, expiresAt) };
}

// draftIssues without its preparation-expiry clause: the preparation must
// still exist and match the listing's category.
export function postIssues(view: ItemView, now = Date.now()): string[] {
  return draftIssues(
    view.preparation ? { ...view, preparation: refreshPreparation(view.preparation, now) } : view,
  );
}
