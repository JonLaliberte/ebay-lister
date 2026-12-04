import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { guardApiRequest } from "@/lib/api-guard";
import { deleteItem, itemChangesSchema, updateItem } from "@/lib/server/items";
import { errorResponse, jsonError, readJson } from "@/lib/server/http";
import { validationMessage } from "@/lib/validation";

const patchSchema = z
  .object({
    revision: z.number().int().min(0),
    saveId: z.string().min(1).max(64),
    changes: itemChangesSchema,
  })
  .strict();

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const { id } = await params;
  const parsed = patchSchema.safeParse(await readJson(req));
  if (!parsed.success)
    return jsonError(400, "INVALID", validationMessage(parsed.error));
  try {
    const revision = await updateItem(
      id,
      parsed.data.revision,
      parsed.data.saveId,
      parsed.data.changes,
    );
    return NextResponse.json({ ok: true, revision });
  } catch (e) {
    return errorResponse("items-patch", e);
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const { id } = await params;
  try {
    await deleteItem(id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse("items-delete", e);
  }
}
