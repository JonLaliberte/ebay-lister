import type { ListingResult } from "./types";

// Where each factual claim in a written listing came from. Private to the
// seller: claims never go into the eBay title, description or specifics.
export const CLAIM_SOURCES = ["photo", "seller_notes", "researched", "unknown"] as const;
export type ClaimSource = (typeof CLAIM_SOURCES)[number];

export interface ListingClaim {
  text: string;
  source: ClaimSource;
  confidence: number; // 0–100, how sure the writer is the claim is right
}

const MAX_CLAIMS = 30;

// The model's claims, kept only when well formed.
export function cleanClaims(raw: unknown): ListingClaim[] {
  if (!Array.isArray(raw)) return [];
  const out: ListingClaim[] = [];
  for (const c of raw) {
    if (!c || typeof c !== "object") continue;
    const { text, source, confidence } = c as Record<string, unknown>;
    if (typeof text !== "string" || !text.trim()) continue;
    if (!CLAIM_SOURCES.includes(source as ClaimSource)) continue;
    const n = Number(confidence);
    out.push({
      text: text.trim().slice(0, 500),
      source: source as ClaimSource,
      confidence: Number.isFinite(n) ? Math.round(Math.min(100, Math.max(0, n))) : 0,
    });
    if (out.length >= MAX_CLAIMS) break;
  }
  return out;
}

// Claims with no direct evidence: the writer's best guesses, for the seller
// to check before posting.
export function unknownsToCheck(listing: Pick<ListingResult, "claims"> | undefined): string[] {
  return (listing?.claims ?? [])
    .filter((c) => c.source === "unknown")
    .map((c) => `${c.text} (best guess, ${c.confidence}% sure)`);
}

// The seller's instructions or locked values mention testing ("Tested and works", "not
// tested"): then the writer follows them instead of the untested default.
export function sellerMentionsTesting(instructions: string | undefined): boolean {
  return /\b(un)?test(ed|ing)?\b/i.test(instructions ?? "");
}

// Seller rule: a listing says "Untested." in its condition notes unless the
// seller's instructions say how it was tested. An item graded for parts or
// not working already says it doesn't work. Pass the seller's instructions
// and locked values together.
export function ensureUntestedNote(
  listing: ListingResult,
  instructions: string | undefined,
): void {
  if (sellerMentionsTesting(instructions)) return;
  if (listing.condition === "FOR_PARTS_OR_NOT_WORKING") return;
  const notes = (listing.condition_notes ?? "").trim();
  if (/\buntested\b/i.test(notes)) return;
  listing.condition_notes = notes ? `Untested. ${notes}` : "Untested.";
}
