import { NextRequest, NextResponse } from "next/server";
import { accessDenied } from "@/lib/api-guard";

// Evaluated once at startup — env vars do not change at runtime.
const isProd = process.env.NODE_ENV === "production";

// Reachable without the access code: the sign-in page and its form, Docker's
// health check, and the privacy page eBay's developer settings link to.
const PUBLIC_PATHS = new Set(["/login", "/api/access", "/api/health", "/privacy"]);

export function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const isApi = pathname.startsWith("/api/");
  let signIn: URL | undefined;
  if (!PUBLIC_PATHS.has(pathname)) {
    const denied = accessDenied(request);
    if (denied) {
      if (isApi || denied.status !== 401) return denied;
      // Show the sign-in form in place (a rewrite, not a redirect): the
      // address stays what the browser asked for, and the form returns there.
      // (Next turns loopback hosts into "localhost" in middleware redirects,
      // which would land the cookie on the wrong host when testing locally.)
      signIn = new URL("/login", request.url);
      signIn.searchParams.set("next", pathname + search);
    }
  }
  if (isApi || (isPrefetch(request) && !signIn)) return NextResponse.next();

  // Fresh nonce for every HTML response. Buffer is polyfilled by Next.js for
  // the Edge runtime; crypto.randomUUID() is part of the Web Crypto API.
  const nonce = Buffer.from(crypto.randomUUID()).toString("base64");

  const csp = [
    "default-src 'self'",
    // 'nonce-...' replaces 'unsafe-inline' for scripts — only the inline chunks
    // Next.js stamps with this nonce will execute. 'strict-dynamic' lets those
    // nonce-tagged scripts load further chunks without widening the policy.
    // 'unsafe-eval' is only added in non-production for webpack HMR / source maps.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${!isProd ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    // blob:/data: for in-browser photo previews
    "img-src 'self' data: blob: https://i.ebayimg.com",
    "connect-src 'self'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
  ].join("; ");

  // Stamp the nonce on the request so Next.js 15 can apply it automatically to
  // the inline <script> tags it generates during SSR (hydration, RSC payload).
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);

  const response = signIn
    ? NextResponse.rewrite(signIn, { request: { headers: requestHeaders } })
    : NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", csp);

  return response;
}

// Prefetch requests don't render HTML and don't need a nonce.
function isPrefetch(request: NextRequest): boolean {
  return (
    request.headers.has("next-router-prefetch") ||
    request.headers.get("purpose") === "prefetch"
  );
}

export const config = {
  // Node, not Edge: the access check uses node:crypto and reads APP_SECRET at
  // runtime.
  runtime: "nodejs",
  // Everything but Next.js internals, static assets and the upload routes:
  // photo uploads must not hit Next's 10 MB middleware body cap. The upload
  // routes check the access code themselves (lib/api-guard.ts).
  matcher: ["/((?!api/uploads/|_next/static|_next/image|favicon.ico).*)"],
};
