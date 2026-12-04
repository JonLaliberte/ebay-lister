import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { completeUpload } from "@/lib/server/uploads";
import { errorResponse } from "@/lib/server/http";

// All photos sent: close the upload and queue its sort.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const { id } = await params;
  try {
    await completeUpload(id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse("uploads-complete", e);
  }
}
