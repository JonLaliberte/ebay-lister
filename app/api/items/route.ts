import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { guardApiRequest } from "@/lib/api-guard";
import { createItem, getItemRow } from "@/lib/server/items";
import { toItemView } from "@/lib/server/views";
import { errorResponse, jsonError, readJson } from "@/lib/server/http";
import { validationMessage } from "@/lib/validation";

const bodySchema = z
  .object({
    uploadId: z.string().min(1).max(36).optional(),
    name: z.string().trim().max(255).optional(),
  })
  .strict();

// New empty item (the owner splits a group or starts one by hand).
export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const parsed = bodySchema.safeParse((await readJson(req)) ?? {});
  if (!parsed.success)
    return jsonError(400, "INVALID", validationMessage(parsed.error));
  try {
    const id = await createItem({
      uploadId: parsed.data.uploadId ?? null,
      name: parsed.data.name || "new-item",
      photoIds: [],
    });
    const row = await getItemRow(id);
    if (!row) return jsonError(404, "NOT_FOUND", "Item not found.");
    return NextResponse.json(toItemView(row, []));
  } catch (e) {
    return errorResponse("items-create", e);
  }
}
