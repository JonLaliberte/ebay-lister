import { NextRequest, NextResponse } from "next/server";
import { ACCESS_COOKIE, accessState } from "./access";

/**
 * The access code (APP_SECRET, see lib/access.ts) is the login for this app.
 * middleware.ts checks it on every page and API request; the guards below
 * check it again for the routes middleware skips (raw photo uploads).
 * Mutations also verify the browser's origin: a login cookie alone doesn't
 * protect the owner's account from cross-site requests.
 */

const RATE_LIMIT_WINDOW_MS = 60_000;
// High enough that a normal session (uploads, edits, status polling) never
// trips it.
const RATE_LIMIT_MAX_REQUESTS = 600;

// One process, one replica: this map sees every request.
const hits = new Map<string, number[]>();

// Behind Cloudflare, cf-connecting-ip is the real client address and can't be
// forged by the client. Other proxies should set (or strip) these headers;
// otherwise a client can pick its own key. That only weakens this soft limit:
// the access code is the gate, and sign-in has a server-wide cap.
function clientIp(req: NextRequest): string {
  return (
    req.headers.get("cf-connecting-ip")?.trim() ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip")?.trim() ||
    "unknown"
  );
}

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const recent = (hits.get(ip) ?? []).filter((t) => t > windowStart);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear(); // bound memory under address-spray
  return recent.length > RATE_LIMIT_MAX_REQUESTS;
}

function tooMany(): NextResponse {
  return NextResponse.json(
    { ok: false, error: "Too many requests — wait a minute and try again." },
    { status: 429 },
  );
}

/** A 401/503 when the request lacks a valid access cookie, or null. */
export function accessDenied(req: NextRequest): NextResponse | null {
  const state = accessState(req.cookies.get(ACCESS_COOKIE)?.value);
  if (state === "open" || state === "granted") return null;
  return state === "unconfigured"
    ? NextResponse.json(
        {
          ok: false,
          error: "This server has no APP_SECRET set. Set it in the server's environment and restart.",
          code: "ACCESS_UNCONFIGURED",
        },
        { status: 503 },
      )
    : NextResponse.json(
        { ok: false, error: "Sign in with the access code.", code: "ACCESS_REQUIRED" },
        { status: 401 },
      );
}

/** Rate limiting for routes that must stay open (status probe, OAuth callback). */
export function rateLimitRequest(req: NextRequest): NextResponse | null {
  return rateLimited(clientIp(req)) ? tooMany() : null;
}

/** Returns an error response when the request isn't allowed, or null to proceed. */
export function guardApiRequest(req: NextRequest): NextResponse | null {
  return guardMutationOrigin(req) ?? (rateLimited(clientIp(req)) ? tooMany() : null);
}

/** Access check plus origin check. Also used by raw photo uploads, which deliberately aren't rate limited. */
export function guardMutationOrigin(req: NextRequest): NextResponse | null {
  return accessDenied(req) ?? checkOrigin(req);
}

/** Origin check only: for the sign-in form, which runs before there is a cookie. */
export function checkOrigin(req: NextRequest): NextResponse | null {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return null;
  const origin = req.headers.get("origin");
  const site = req.headers.get("sec-fetch-site");
  // Browsers send Origin on cross-origin mutations. Headerless CLI requests
  // still work with the access cookie; missing Origin must not excuse a browser that
  // explicitly identifies this as a cross-site/same-site request.
  let allowed = !site || site === "same-origin";
  if (origin !== null) {
    try {
      // Host is the browser's request target. Next's URL can contain the
      // server bind address instead (e.g. 0.0.0.0). Don't trust forwarded-host
      // headers here; APP_URL covers proxies that rewrite the real Host.
      const target = new URL(req.url);
      const host = req.headers.get("host");
      if (host) target.host = host;
      const publicOrigin = process.env.APP_URL ? new URL(process.env.APP_URL).origin : undefined;
      allowed = allowed && (origin === target.origin || origin === publicOrigin);
    } catch {
      allowed = false;
    }
  }
  return allowed ? null : NextResponse.json(
    { ok: false, error: "Cross-origin changes are not allowed." },
    { status: 403 },
  );
}

/** Log the real error server-side; return only a safe message to the client. */
export function safeErrorResponse(
  context: string,
  e: unknown,
  fallback: string,
): NextResponse {
  console.error(`[${context}]`, e);
  return NextResponse.json({ ok: false, error: fallback }, { status: 500 });
}
