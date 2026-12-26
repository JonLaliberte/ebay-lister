import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { LiveListingError } from "@/lib/ebay/publish";
import { errorResponse, jsonError, readJson } from "@/lib/server/http";
import { liveRequest, updateLiveListing } from "@/lib/server/live-listing";
import { validationMessage } from "@/lib/validation";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const parsed = liveRequest.safeParse(await readJson(req));
  if (!parsed.success) return jsonError(400, "INVALID", validationMessage(parsed.error));
  try {
    const result = await updateLiveListing((await params).id, parsed.data);
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    if (e instanceof LiveListingError) return jsonError(422, "LIVE_UPDATE", e.message);
    return errorResponse("live-update", e);
  }
}
