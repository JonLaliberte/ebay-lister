import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { itemActionErrorResponse, recheckPrices } from "@/lib/server/item-actions";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const blocked = guardApiRequest(req);
  if (blocked) return blocked;
  const { id } = await params;
  try {
    await recheckPrices(id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return itemActionErrorResponse(e, "items/recheck-prices");
  }
}
