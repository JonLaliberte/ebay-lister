import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { checkSoldPrices, itemActionErrorResponse } from "@/lib/server/item-actions";

// Synchronous: one SoldComps search, which uses one of the account's monthly
// searches. Never queued or retried.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const blocked = guardApiRequest(req);
  if (blocked) return blocked;
  const { id } = await params;
  try {
    return NextResponse.json({ ok: true, soldComps: await checkSoldPrices(id) });
  } catch (e) {
    return itemActionErrorResponse(e, "items/sold-comps");
  }
}
