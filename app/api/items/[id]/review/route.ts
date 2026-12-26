import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { itemActionErrorResponse } from "@/lib/server/item-actions";
import { requestReview, StageError } from "@/lib/server/items";
import { reviewModel } from "@/lib/server/settings";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const blocked = guardApiRequest(req);
  if (blocked) return blocked;
  const { id } = await params;
  try {
    if (!(await reviewModel()))
      throw new StageError("Turn on listing reviews in Model Settings first.");
    await requestReview(id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return itemActionErrorResponse(e, "items/review");
  }
}
