import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { jsonError } from "@/lib/server/http";
import { itemActionErrorResponse, rewriteWithComps } from "@/lib/server/item-actions";
import { PauseQueueError } from "@/lib/server/queue";
import { openaiAuthError, openaiTransientStatus } from "@/lib/openai";

// Proposes a title and description rewritten with the item's comps as
// references. The page applies the answer as an edit.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const blocked = guardApiRequest(req);
  if (blocked) return blocked;
  const { id } = await params;
  try {
    return NextResponse.json({ ok: true, ...(await rewriteWithComps(id)) });
  } catch (e) {
    // Missing key, rejected key or no credit: say so rather than "try again".
    const auth = e instanceof PauseQueueError ? e : openaiAuthError(e);
    if (auth) return jsonError(503, "OPENAI", auth.message);
    if (openaiTransientStatus(e))
      return jsonError(503, "BUSY_UPSTREAM", "OpenAI is busy right now. Try again in a minute.");
    return itemActionErrorResponse(e, "items/rewrite-with-comps");
  }
}
