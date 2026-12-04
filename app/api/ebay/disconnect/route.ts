import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { clearConnection } from "@/lib/ebay/session";

export const dynamic = "force-dynamic";

// Forget the stored eBay connection.
export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;

  await clearConnection();
  return NextResponse.json({ ok: true });
}
