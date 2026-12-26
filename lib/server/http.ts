import { NextRequest, NextResponse } from "next/server";
import { safeErrorResponse } from "@/lib/api-guard";
import {
  ItemBusyError,
  ItemConflictError,
  ItemNotFoundError,
  PhotoNotFoundError,
  StageError,
} from "@/lib/server/items";
import {
  InvalidUploadPhotoError,
  PhotoClaimedError,
  PhotoTooLargeError,
  UploadClosedError,
  UploadPhotoMovedError,
  UploadNotFoundError,
} from "@/lib/server/uploads";

// Shared JSON helpers for the state API routes.

export function jsonError(
  status: number,
  code: string,
  error: string,
): NextResponse {
  return NextResponse.json({ ok: false, code, error }, { status });
}

/** Parsed JSON body, or undefined when the body isn't valid JSON. */
export async function readJson(req: NextRequest): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}

/** Maps the item/photo/upload errors to their status codes; anything else is a 500. */
export function errorResponse(context: string, e: unknown): NextResponse {
  if (
    e instanceof ItemNotFoundError ||
    e instanceof PhotoNotFoundError ||
    e instanceof UploadNotFoundError
  )
    return jsonError(404, "NOT_FOUND", e.message);
  if (e instanceof ItemConflictError)
    return jsonError(409, "CONFLICT", "Changed elsewhere — reload the item.");
  if (e instanceof ItemBusyError)
    return jsonError(409, "BUSY", "This item is busy — wait for it to finish.");
  if (e instanceof StageError) return jsonError(409, "STAGE", e.message);
  if (e instanceof UploadClosedError)
    return jsonError(409, "CLOSED", e.message);
  if (e instanceof UploadPhotoMovedError)
    return jsonError(409, "PHOTO_MOVED", e.message);
  if (e instanceof PhotoTooLargeError)
    return jsonError(413, "TOO_LARGE", e.message);
  if (e instanceof PhotoClaimedError)
    return jsonError(400, "PHOTO_CLAIMED", e.message);
  if (e instanceof InvalidUploadPhotoError)
    return jsonError(400, "INVALID_PHOTO", e.message);
  return safeErrorResponse(
    context,
    e,
    "Something went wrong — please try again.",
  );
}
