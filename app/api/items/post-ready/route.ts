import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { guardApiRequest, safeErrorResponse } from "@/lib/api-guard";
import { postReadyItems } from "@/lib/server/item-actions";

const bodySchema = z.object({
  ids: z.array(z.string().min(1).max(36)).max(500).optional(),
});

export async function POST(req: NextRequest) {
  const blocked = guardApiRequest(req);
  if (blocked) return blocked;
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return NextResponse.json({ ok: false, error: "Send a JSON object." }, { status: 415 });
  const parsed = bodySchema.safeParse(await req.json().catch(() => undefined));
  if (!parsed.success)
    return NextResponse.json({ ok: false, error: "Send { ids?: string[] }." }, { status: 400 });
  try {
    const { queued, skipped } = await postReadyItems(parsed.data.ids);
    return NextResponse.json({ ok: true, queued, skipped });
  } catch (e) {
    return safeErrorResponse("items/post-ready", e, "Could not queue the posts.");
  }
}
