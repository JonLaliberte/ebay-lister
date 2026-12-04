import { NextRequest, NextResponse } from "next/server";
import { accessDenied, rateLimitRequest } from "@/lib/api-guard";
import { isEbayConfigured } from "@/lib/ebay/config";
import { loadConnection } from "@/lib/ebay/session";

export const dynamic = "force-dynamic";

// Lightweight check the UI calls on load: is eBay set up + connected?
// Returns booleans only; rate limited like every route.
export async function GET(req: NextRequest) {
  const limited = accessDenied(req) ?? rateLimitRequest(req);
  if (limited) return limited;

  const configured = isEbayConfigured();
  const conn = await loadConnection();
  return NextResponse.json({ configured, connected: Boolean(conn) });
}
