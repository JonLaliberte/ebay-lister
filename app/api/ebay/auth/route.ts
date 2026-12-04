import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { buildAuthorizeUrl } from "@/lib/ebay/oauth";
import { EBAY_STATE_COOKIE } from "@/lib/ebay/session";

export const dynamic = "force-dynamic";

function setStateCookie(res: NextResponse, state: string): void {
  // Short-lived CSRF guard, verified in the callback.
  res.cookies.set(EBAY_STATE_COOKIE, state, {
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    path: "/",
    maxAge: 600,
  });
}

// Kick off the eBay connection: returns eBay's consent URL and sets the
// short-lived state cookie the callback checks. The app calls this with POST;
// a plain GET (a link or a crawler) is refused.
export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;

  try {
    const state = crypto.randomUUID();
    const url = buildAuthorizeUrl(state);
    const res = NextResponse.json({ ok: true, url });
    setStateCookie(res, state);
    return res;
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: (e as Error).message },
      { status: 500 }
    );
  }
}

export async function GET() {
  return NextResponse.json(
    { ok: false, error: "Use the app to start eBay authorization." },
    { status: 405, headers: { Allow: "POST" } }
  );
}
