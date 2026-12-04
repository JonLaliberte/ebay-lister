import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { resumeQueue } from "@/lib/server/queue";
import { errorResponse } from "@/lib/server/http";

// Clears the pause set when OpenAI rejected the key or ran out of credit.
export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  try {
    await resumeQueue();
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse("queue-resume", e);
  }
}
