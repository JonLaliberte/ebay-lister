import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { confirmItems, getItemRow } from "@/lib/server/items";
import { errorResponse, jsonError } from "@/lib/server/http";

// Gate 1 for one item: grouped → writing, queues write_item.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const { id } = await params;
  try {
    if (!(await getItemRow(id)))
      return jsonError(404, "NOT_FOUND", "Item not found.");
    if ((await confirmItems([id])) === 0)
      return jsonError(
        409,
        "STAGE",
        "Only a grouped item with at least one photo can be confirmed.",
      );
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse("items-confirm", e);
  }
}
