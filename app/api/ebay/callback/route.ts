import { NextRequest, NextResponse } from "next/server";
import { rateLimitRequest } from "@/lib/api-guard";
import { exchangeCode } from "@/lib/ebay/oauth";
import {
  EBAY_STATE_COOKIE,
  connectionFromToken,
  saveConnection,
} from "@/lib/ebay/session";

export const dynamic = "force-dynamic";

function appUrl(req: NextRequest, path: string): URL {
  // Prefer an explicit APP_URL; otherwise derive from the request.
  const base = process.env.APP_URL || req.nextUrl.origin;
  return new URL(path, base);
}

// eBay redirects the user back here with ?code=... after they consent.
// It's a browser redirect from eBay, so it is protected by the state cookie
// below plus the rate limiter.
export async function GET(req: NextRequest) {
  const limited = rateLimitRequest(req);
  if (limited) return limited;

  const code = req.nextUrl.searchParams.get("code");
  const state = req.nextUrl.searchParams.get("state");
  const expectedState = req.cookies.get(EBAY_STATE_COOKIE)?.value;

  if (!code) {
    return NextResponse.redirect(appUrl(req, "/settings?ebay=error&msg=No+authorization+code"));
  }
  if (!state || !expectedState || state !== expectedState) {
    return NextResponse.redirect(appUrl(req, "/settings?ebay=error&msg=State+mismatch"));
  }

  try {
    const token = await exchangeCode(code);
    if (!token.refresh_token) {
      throw new Error("eBay did not return a refresh token.");
    }
    await saveConnection(
      connectionFromToken(token.refresh_token, token.refresh_token_expires_in)
    );
    const res = NextResponse.redirect(appUrl(req, "/settings?ebay=connected"));
    res.cookies.delete(EBAY_STATE_COOKIE);
    return res;
  } catch (e) {
    const msg = encodeURIComponent((e as Error).message);
    return NextResponse.redirect(appUrl(req, `/settings?ebay=error&msg=${msg}`));
  }
}
