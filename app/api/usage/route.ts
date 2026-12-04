import { NextRequest, NextResponse } from "next/server";
import { accessDenied } from "@/lib/api-guard";
import { usageSummary } from "@/lib/server/usage";
import { errorResponse, jsonError } from "@/lib/server/http";

// Read by the sidebar about once a minute; like /api/state it skips the rate
// limiter.
export async function GET(req: NextRequest) {
  const denied = accessDenied(req);
  if (denied) return denied;
  const raw = req.nextUrl.searchParams.get("days");
  const days = raw === null ? 30 : Number(raw);
  if (!Number.isInteger(days) || days < 1 || days > 365)
    return jsonError(400, "BAD_DAYS", "days must be a whole number from 1 to 365.");
  try {
    return NextResponse.json(await usageSummary(days));
  } catch (e) {
    return errorResponse("usage", e);
  }
}
