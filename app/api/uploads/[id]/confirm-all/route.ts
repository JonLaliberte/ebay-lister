import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { confirmUploadItems } from "@/lib/server/uploads";
import { errorResponse } from "@/lib/server/http";

// Gate 1 for every grouped item of one upload.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const { id } = await params;
  try {
    const confirmed = await confirmUploadItems(id);
    return NextResponse.json({ ok: true, confirmed });
  } catch (e) {
    return errorResponse("uploads-confirm-all", e);
  }
}
