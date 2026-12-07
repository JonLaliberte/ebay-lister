import { createHmac, createHash, timingSafeEqual } from "node:crypto";

/**
 * The app's own login: one access code (APP_SECRET) shared by the owner's
 * devices. Entering it on /login sets a signed, HttpOnly cookie; middleware
 * and the API guards check that cookie on every page and API request.
 *
 * It works on its own or behind another login such as Cloudflare Access.
 * Without APP_SECRET the app is open in development and tests, and refuses
 * every request in production, so a deployment can never run unprotected
 * by accident.
 *
 * ACCESS_CODE_DISABLED=true turns this login off entirely, for a deployment
 * that already sits behind another login (Cloudflare Access, an
 * authenticating proxy). Unset, the access code stays required.
 *
 * Node runtime only (node:crypto): middleware.ts runs on Node, not Edge.
 */

export const ACCESS_COOKIE = "lister_access";
const MAX_AGE_SECONDS = 180 * 24 * 60 * 60;

export type AccessState = "open" | "granted" | "denied" | "unconfigured";

/** True when ACCESS_CODE_DISABLED is "true" or "1": no access code at all. */
export function accessCodeDisabled(): boolean {
  const v = process.env.ACCESS_CODE_DISABLED?.trim().toLowerCase();
  return v === "true" || v === "1";
}

function secret(): string | undefined {
  return process.env.APP_SECRET || undefined;
}

function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

function sign(expires: number, key: string): string {
  return createHmac("sha256", key).update(`lister-access:${expires}`).digest("base64url");
}

function equal(a: string, b: string): boolean {
  // Hash first so lengths always match and nothing leaks through timing.
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** True when the typed code matches APP_SECRET. */
export function checkAccessCode(code: string): boolean {
  const key = secret();
  return Boolean(key) && equal(code, key!);
}

/** A fresh cookie value: expiry plus a signature made with APP_SECRET. */
export function issueAccessToken(now = Date.now()): string {
  const key = secret();
  if (!key) throw new Error("APP_SECRET is not set.");
  const expires = Math.floor(now / 1000) + MAX_AGE_SECONDS;
  return `${expires}.${sign(expires, key)}`;
}

/** Changing APP_SECRET signs everyone out. */
export function verifyAccessToken(token: string | undefined, now = Date.now()): boolean {
  const key = secret();
  if (!key || !token) return false;
  const [exp, sig] = token.split(".");
  const expires = Number(exp);
  if (!sig || !Number.isInteger(expires) || expires * 1000 <= now) return false;
  return equal(sig, sign(expires, key));
}

export function accessState(token: string | undefined): AccessState {
  if (accessCodeDisabled()) return "open";
  if (!secret()) return isProduction() ? "unconfigured" : "open";
  return verifyAccessToken(token) ? "granted" : "denied";
}

export function accessCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    // Plain http only for local development.
    secure: (process.env.APP_URL ?? "").startsWith("https://"),
    path: "/",
    maxAge: MAX_AGE_SECONDS,
  };
}

/** Where to go after signing in: a path on this site only. */
export function safeNext(next: unknown): string {
  // Browsers drop tabs and newlines and read a backslash as "/" when
  // resolving a Location, so "/<tab>/evil.test" would leave the site: refuse
  // those outright. Then normalize, and refuse anything that resolves
  // elsewhere or still starts with "//" (from "/.//evil.test").
  if (typeof next !== "string" || !next.startsWith("/") || /[\u0000-\u001f\u007f\\]/.test(next))
    return "/";
  try {
    const url = new URL(next, "http://app.invalid");
    const path = url.pathname + url.search + url.hash;
    return url.origin === "http://app.invalid" && !path.startsWith("//") ? path : "/";
  } catch {
    return "/";
  }
}
