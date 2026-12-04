import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { guardApiRequest } from "@/lib/api-guard";
import { getPhotoRow, movePhoto, updatePhoto } from "@/lib/server/items";
import { errorResponse, jsonError, readJson } from "@/lib/server/http";
import { validationMessage } from "@/lib/validation";

const bodySchema = z
  .object({
    itemId: z.string().min(1).max(36).nullable().optional(),
    position: z.number().int().min(0).max(10_000).optional(),
    analysisSelected: z.boolean().optional(),
    removed: z.boolean().optional(),
  })
  .strict();

// Move (to an item, within one, or to the inbox), select for analysis, remove.
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const { id } = await params;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success)
    return jsonError(400, "INVALID", validationMessage(parsed.error));
  const body = parsed.data;
  try {
    if (body.itemId !== undefined || body.position !== undefined) {
      let target = body.itemId;
      if (target === undefined) {
        const photo = await getPhotoRow(id);
        if (!photo || photo.removedAt)
          return jsonError(404, "NOT_FOUND", "Photo not found.");
        target = photo.itemId;
      }
      await movePhoto(id, target, body.position);
    }
    if (body.analysisSelected !== undefined || body.removed)
      await updatePhoto(id, {
        analysisSelected: body.analysisSelected,
        removed: body.removed,
      });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse("photos-patch", e);
  }
}
