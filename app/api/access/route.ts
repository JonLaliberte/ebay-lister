import { NextRequest, NextResponse } from "next/server";
import { checkOrigin } from "@/lib/api-guard";
import {
  ACCESS_COOKIE,
  accessCodeDisabled,
  accessCookieOptions,
  checkAccessCode,
  issueAccessToken,
  safeNext,
} from "@/lib/access";

// Sign-in form target (app/login/page.tsx). Reachable without the cookie.

const WINDOW_MS = 60_000;
// Per client address, and for the whole server. Client-address headers can be
// forged when no proxy sets them, so the server-wide cap on wrong codes is
// what actually bounds guessing; the per-client one keeps one noisy client
// from locking everyone else out in the normal case.
const MAX_TRIES_PER_CLIENT = 10;
const MAX_FAILURES_TOTAL = 30;
const tries = new Map<string, number[]>();
let failures: number[] = [];

const recent = (times: number[], now: number) => times.filter((t) => t > now - WINDOW_MS);

function clientKey(req: NextRequest): string {
  return (
    req.headers.get("cf-connecting-ip")?.trim() ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

function tooManyTries(req: NextRequest, now: number): boolean {
  failures = recent(failures, now);
  if (failures.length >= MAX_FAILURES_TOTAL) return true;
  const key = clientKey(req);
  const mine = recent(tries.get(key) ?? [], now);
  mine.push(now);
  if (tries.size >= 5000 && !tries.has(key)) {
    // Drop the oldest client instead of forgetting everyone.
    const oldest = tries.keys().next().value;
    if (oldest !== undefined) tries.delete(oldest);
  }
  tries.delete(key);
  tries.set(key, mine);
  return mine.length > MAX_TRIES_PER_CLIENT;
}

// Relative Location: the browser resolves it against the address it used,
// which stays right behind proxies that rewrite the Host header.
function redirect(location: string): NextResponse {
  return new NextResponse(null, { status: 303, headers: { Location: location } });
}

export async function POST(req: NextRequest) {
  const denied = checkOrigin(req);
  if (denied) return denied;
  const form = await req.formData().catch(() => null);
  const next = safeNext(form?.get("next"));
  // ACCESS_CODE_DISABLED: no code to check and no cookie to set.
  if (accessCodeDisabled()) return redirect(next);
  const back = (error: string) =>
    redirect(`/login?error=${error}&next=${encodeURIComponent(next)}`);
  const now = Date.now();
  if (tooManyTries(req, now)) return back("busy");
  const code = form?.get("code");
  if (typeof code !== "string" || !checkAccessCode(code)) {
    failures.push(now);
    return back("wrong");
  }
  const res = redirect(next);
  res.cookies.set(ACCESS_COOKIE, issueAccessToken(), accessCookieOptions());
  return res;
}
