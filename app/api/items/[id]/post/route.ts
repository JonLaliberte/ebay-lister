import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { itemActionErrorResponse, requestPost } from "@/lib/server/item-actions";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const blocked = guardApiRequest(req);
  if (blocked) return blocked;
  const { id } = await params;
  try {
    const result = await requestPost(id);
    return result.ok
      ? NextResponse.json({ ok: true })
      : NextResponse.json({ ok: false, issues: result.issues }, { status: 422 });
  } catch (e) {
    return itemActionErrorResponse(e, "items/post");
  }
}
