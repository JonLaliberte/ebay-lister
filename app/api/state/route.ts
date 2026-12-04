import { NextRequest, NextResponse } from "next/server";
import { accessDenied } from "@/lib/api-guard";
import { readState } from "@/lib/server/views";
import { errorResponse, jsonError } from "@/lib/server/http";

// Polled every few seconds by every open page, so it skips the rate limiter
// (see the HTTP API table in the plan).
export async function GET(req: NextRequest) {
  const denied = accessDenied(req);
  if (denied) return denied;
  const raw = req.nextUrl.searchParams.get("since");
  let since: Date | undefined;
  if (raw) {
    since = new Date(raw);
    if (Number.isNaN(since.getTime()))
      return jsonError(400, "BAD_SINCE", "since must be an ISO timestamp.");
  }
  try {
    return NextResponse.json(await readState(since));
  } catch (e) {
    return errorResponse("state", e);
  }
}
