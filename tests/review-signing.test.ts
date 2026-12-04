import { createHmac } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { signReview, verifyReview } from "@/lib/review";

const SECRET = "s".repeat(64);

afterEach(() => vi.unstubAllEnvs());

it("signs preparation receipts with SESSION_SECRET", () => {
  vi.stubEnv("SESSION_SECRET", SECRET);
  const expiresAt = Date.now() + 3600_000;
  expect(signReview("625", expiresAt)).toBe(
    createHmac("sha256", SECRET).update(`625:${expiresAt}`).digest("hex"),
  );
});

it("no longer reads APP_SECRET", () => {
  vi.stubEnv("SESSION_SECRET", "");
  vi.stubEnv("APP_SECRET", "legacy-access-code");
  expect(() => signReview("625", Date.now() + 1000)).toThrow(/SESSION_SECRET/);
});

it("verifies its own signature", () => {
  vi.stubEnv("SESSION_SECRET", SECRET);
  const expiresAt = Date.now() + 3600_000;
  expect(verifyReview("625", expiresAt, signReview("625", expiresAt))).toBe(true);
});

it("rejects a signature for another category or made with another secret", () => {
  vi.stubEnv("SESSION_SECRET", SECRET);
  const expiresAt = Date.now() + 3600_000;
  const signature = signReview("625", expiresAt);
  expect(verifyReview("626", expiresAt, signature)).toBe(false);
  vi.stubEnv("SESSION_SECRET", "t".repeat(64));
  expect(verifyReview("625", expiresAt, signature)).toBe(false);
});

it("rejects expired receipts and expiries more than a day out", () => {
  vi.stubEnv("SESSION_SECRET", SECRET);
  const past = Date.now() - 1000;
  const farFuture = Date.now() + 2 * 86400_000;
  expect(verifyReview("625", past, signReview("625", past))).toBe(false);
  expect(verifyReview("625", farFuture, signReview("625", farFuture))).toBe(false);
});
