import { NextRequest } from "next/server";
import { accessDenied } from "@/lib/api-guard";
import { getPhotoRow } from "@/lib/server/items";
import {
  InvalidPhotoIdError,
  readOriginal,
  readVariant,
  type Variant,
} from "@/lib/server/photo-store";
import { errorResponse, jsonError } from "@/lib/server/http";

const VARIANTS = new Set(["preview", "analysis", "upload", "original"]);

// Photo bytes. A photo id's files never change once written, so browsers may
// cache them for a year. Not rate limited: a review screen loads hundreds.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; variant: string }> },
) {
  // Middleware checks this too; repeated so the route never depends on it.
  const denied = accessDenied(req);
  if (denied) return denied;
  const { id, variant } = await params;
  if (!VARIANTS.has(variant))
    return jsonError(404, "NOT_FOUND", "Photo not found.");
  try {
    const photo = await getPhotoRow(id);
    if (!photo || photo.removedAt)
      return jsonError(404, "NOT_FOUND", "Photo not found.");
    const bytes =
      variant === "original"
        ? await readOriginal(id)
        : await readVariant(id, variant as Variant);
    if (!bytes) return jsonError(404, "NOT_FOUND", "Photo not found.");
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": variant === "original" ? photo.mediaType : "image/jpeg",
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "private, max-age=31536000, immutable",
      },
    });
  } catch (e) {
    if (e instanceof InvalidPhotoIdError)
      return jsonError(404, "NOT_FOUND", "Photo not found.");
    return errorResponse("photos-get", e);
  }
}
