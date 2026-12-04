import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { guardApiRequest } from "@/lib/api-guard";
import { createUpload } from "@/lib/server/uploads";
import { errorResponse, jsonError, readJson } from "@/lib/server/http";
import { validationMessage } from "@/lib/validation";

const bodySchema = z
  .object({ itemId: z.string().min(1).max(36).optional() })
  .strict();

// Starts an upload; the browser then PUTs each original to it. With an
// itemId, the photos are added to that item instead of being sorted.
export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const parsed = bodySchema.safeParse((await readJson(req)) ?? {});
  if (!parsed.success)
    return jsonError(400, "INVALID", validationMessage(parsed.error));
  try {
    return NextResponse.json(await createUpload(parsed.data.itemId ?? null));
  } catch (e) {
    return errorResponse("uploads-create", e);
  }
}
