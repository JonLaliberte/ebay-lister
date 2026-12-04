import { createHmac, timingSafeEqual } from "node:crypto";

// Receipt binds the metadata to the draft's category, not its editable values.
// Facts are still validated against fresh metadata immediately before publishing.
// Signed with SESSION_SECRET, the server's one secret (it also encrypts the
// stored eBay connection).
export function signReview(categoryId: string, expiresAt: number): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret)
    throw new Error("SESSION_SECRET is required to prepare a publishable draft.");
  return createHmac("sha256", secret)
    .update(`${categoryId}:${expiresAt}`)
    .digest("hex");
}
export function verifyReview(
  categoryId: string,
  expiresAt: number,
  signature: string,
): boolean {
  if (
    !Number.isFinite(expiresAt) ||
    expiresAt < Date.now() ||
    expiresAt > Date.now() + 86400_000
  )
    return false;
  const expected = signReview(categoryId, expiresAt);
  return (
    signature.length === expected.length &&
    timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  );
}
