import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest, guardMutationOrigin } from "@/lib/api-guard";
import { addUploadPhoto, MAX_PHOTO_BYTES, removeUploadPhoto } from "@/lib/server/uploads";
import { errorResponse, jsonError } from "@/lib/server/http";

// Reads the body in chunks and stops as soon as it exceeds `limit`, instead
// of buffering the whole thing first (req.arrayBuffer() would) — a chunked
// body, or one with a lying/missing content-length, is never fully read into
// memory on this unguarded route. Returns null when the limit is exceeded.
async function readBodyWithLimit(
  req: NextRequest,
  limit: number,
): Promise<Uint8Array | null> {
  const body = req.body;
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// Raw original bytes, one request per photo. Not rate limited: one upload
// sends hundreds of these. Repeating a PUT replaces the same photo.
export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; photoId: string }> },
) {
  const denied = guardMutationOrigin(req);
  if (denied) return denied;
  const { id, photoId } = await params;
  // Fast path: a truthful content-length rejects an oversized photo before
  // any of its bytes are read.
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_PHOTO_BYTES)
    return jsonError(413, "TOO_LARGE", "Photos must be 60 MB or smaller.");
  let bytes: Uint8Array;
  try {
    const read = await readBodyWithLimit(req, MAX_PHOTO_BYTES);
    if (read === null)
      return jsonError(413, "TOO_LARGE", "Photos must be 60 MB or smaller.");
    bytes = read;
  } catch {
    return jsonError(400, "INVALID_PHOTO", "The photo didn't arrive whole.");
  }
  try {
    await addUploadPhoto(
      id,
      photoId,
      bytes,
      req.headers.get("content-type") ?? "",
    );
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse("uploads-photo", e);
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; photoId: string }> },
) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const { id, photoId } = await params;
  try {
    await removeUploadPhoto(id, photoId);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return errorResponse("uploads-photo-delete", e);
  }
}
