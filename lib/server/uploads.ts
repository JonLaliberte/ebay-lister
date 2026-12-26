import crypto from "node:crypto";
import { and, eq, lte } from "drizzle-orm";
import { getDb } from "@/lib/server/db";
import { items, photos, uploads } from "@/lib/server/schema";
import { putOriginal } from "@/lib/server/photo-store";
import { enqueue } from "@/lib/server/queue";
import { withDeadlockRetry } from "@/lib/server/tx";
import {
  assertPhotosMutable,
  confirmItems,
  getItemRow,
  ItemNotFoundError,
  removeLockedPhoto,
} from "@/lib/server/items";
import { toUploadView } from "@/lib/server/views";
import type { UploadView } from "@/lib/types";

// One PUT per original photo; iPhone ProRAW/HEIC originals stay well under.
export const MAX_PHOTO_BYTES = 60 * 1024 * 1024;
// An upload nobody finished (tab closed mid-way) is completed after a day idle.
export const IDLE_UPLOAD_MS = 24 * 60 * 60 * 1000;
// Photo ids are browser-generated UUIDs; they also name the photo's folder.
const PHOTO_ID = /^[A-Za-z0-9-]{1,36}$/;

export class UploadNotFoundError extends Error {} // → 404
export class UploadClosedError extends Error {} // upload no longer accepting photos → 409
export class PhotoTooLargeError extends Error {} // → 413
export class InvalidUploadPhotoError extends Error {} // bad id, empty body, id of another upload → 400
// The photo already arrived in another upload → 400 with its own code, so a
// phone resending a shot whose first answer was lost knows it is safe here.
export class PhotoClaimedError extends InvalidUploadPhotoError {}
export class UploadPhotoMovedError extends Error {} // photo moved to another listing → 409

function mediaTypeOf(contentType: string): string {
  const t = contentType.split(";")[0].trim().toLowerCase();
  return t.length <= 64 && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(t)
    ? t
    : "application/octet-stream";
}

type UploadRow = typeof uploads.$inferSelect;
type PhotoRow = typeof photos.$inferSelect;

function assertUploadOpen(
  upload: UploadRow | undefined,
): asserts upload is UploadRow {
  if (!upload) throw new UploadNotFoundError("Upload not found.");
  if (upload.state !== "uploading")
    throw new UploadClosedError(
      "This upload is already complete — start a new upload.",
    );
}

function assertPhotoClaimable(
  existing: PhotoRow | undefined,
  uploadId: string,
): void {
  if (existing && existing.uploadId !== uploadId)
    throw new PhotoClaimedError("That photo id belongs to another upload.");
}

function assertPhotoId(photoId: string): void {
  if (!PHOTO_ID.test(photoId))
    throw new InvalidUploadPhotoError(
      "Photo id must be 1–36 letters, numbers or hyphens.",
    );
}

/**
 * A new upload. With `itemId`, its photos are added to that item when it
 * completes instead of being sorted into new items; the item must exist and
 * be able to take photos now (not posted, not being written or posted).
 */
export async function createUpload(
  itemId: string | null = null,
): Promise<UploadView> {
  if (itemId !== null) {
    const item = await getItemRow(itemId);
    if (!item) throw new ItemNotFoundError("Item not found.");
    assertPhotosMutable(item);
  }
  const now = new Date();
  const row = {
    id: crypto.randomUUID(),
    state: "uploading",
    photoCount: 0,
    itemId,
    error: null,
    createdAt: now,
    completedAt: null,
    updatedAt: now,
  };
  await getDb().insert(uploads).values(row);
  return toUploadView(row);
}

/**
 * Stores one original. Sending the same photo id again (a retry after a
 * network blip) replaces the bytes and keeps a single photo row.
 */
export async function addUploadPhoto(
  uploadId: string,
  photoId: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<void> {
  assertPhotoId(photoId);
  if (bytes.byteLength === 0)
    throw new InvalidUploadPhotoError("The photo is empty.");
  if (bytes.byteLength > MAX_PHOTO_BYTES)
    throw new PhotoTooLargeError("Photos must be 60 MB or smaller.");
  const mediaType = mediaTypeOf(contentType);

  // Cheap, unlocked pre-check so an obviously invalid request (unknown or
  // closed upload, an id already claimed by another upload) is rejected
  // without ever writing to disk. This is a fast path, not the source of
  // truth — the transaction below re-checks both under lock before touching
  // any row or the original file.
  const [precheckUpload] = await getDb()
    .select()
    .from(uploads)
    .where(eq(uploads.id, uploadId));
  assertUploadOpen(precheckUpload);
  const [precheckPhoto] = await getDb()
    .select()
    .from(photos)
    .where(eq(photos.id, photoId));
  assertPhotoClaimable(precheckPhoto, uploadId);

  await withDeadlockRetry(() =>
    getDb().transaction(async (tx) => {
      const [upload] = await tx
        .select()
        .from(uploads)
        .where(eq(uploads.id, uploadId))
        .for("update");
      assertUploadOpen(upload);
      const [existing] = await tx
        .select()
        .from(photos)
        .where(eq(photos.id, photoId))
        .for("update");
      assertPhotoClaimable(existing, uploadId);
      if (existing?.removedAt)
        throw new InvalidUploadPhotoError("That photo was removed.");

      // Taken after every lock this transaction needs, so a run that waited
      // behind another transaction's lock (or was rerun by withDeadlockRetry)
      // still stamps updatedAt at commit time, not when the wait started.
      const now = new Date();

      if (existing) {
        await tx
          .update(photos)
          .set({ mediaType, processedAt: null, error: null, updatedAt: now })
          .where(eq(photos.id, photoId));
      } else {
        await tx.insert(photos).values({
          id: photoId,
          uploadId,
          itemId: null,
          position: 0,
          mediaType,
          analysisSelected: true,
          createdAt: now,
          updatedAt: now,
        });
      }
      await tx
        .update(uploads)
        .set({
          photoCount: existing ? upload.photoCount : upload.photoCount + 1,
          updatedAt: now,
        })
        .where(eq(uploads.id, uploadId));

      // Replace the original only after validating the upload and claiming
      // the photo id under lock. Completion must wait until the bytes land;
      // otherwise a late PUT could overwrite a photo already being sorted.
      // Insert new rows before writing, so competing uploads cannot both
      // replace the original for an id that was absent at the pre-check.
      await putOriginal(photoId, bytes);
    }),
  );
}

/** Removes a shot and prevents any in-flight PUT from bringing it back. */
export async function removeUploadPhoto(uploadId: string, photoId: string): Promise<void> {
  assertPhotoId(photoId);
  await withDeadlockRetry(() =>
    getDb().transaction(async (tx) => {
      const [upload] = await tx.select().from(uploads).where(eq(uploads.id, uploadId)).for("update");
      assertUploadOpen(upload);
      const [photo] = await tx.select().from(photos).where(eq(photos.id, photoId)).for("update");
      assertPhotoClaimable(photo, uploadId);
      if (photo?.removedAt) return;
      // Until Done, shots for a listing can still be in the upload's inbox.
      // A shot attached to a different listing is owned by that listing now.
      if (photo?.itemId != null && photo.itemId !== upload.itemId)
        throw new UploadPhotoMovedError("That photo was moved to another listing.");

      const [target] = upload.itemId
        ? await tx.select().from(items).where(eq(items.id, upload.itemId)).for("update")
        : [];
      if (target) assertPhotosMutable(target);
      const owner = photo?.itemId ? target : undefined;
      const now = new Date();
      if (photo) {
        await removeLockedPhoto(tx, photo, owner ?? null, now);
      } else {
        // The browser can abort before the PUT reaches its transaction.
        await tx.insert(photos).values({
          id: photoId,
          uploadId,
          mediaType: "application/octet-stream",
          removedAt: now,
          createdAt: now,
          updatedAt: now,
        });
      }
      await tx.update(uploads).set({
        photoCount: photo ? Math.max(0, upload.photoCount - 1) : upload.photoCount,
        updatedAt: now,
      }).where(eq(uploads.id, uploadId));
    }),
  );
}

/**
 * No more photos: the upload moves to `sorting` and `sort_upload` is queued,
 * in the same transaction as the stage move — if the enqueue fails, the
 * upload stays `uploading` instead of being stuck `sorting` with no job to
 * move it along. Repeating it is safe. An upload with no photos is closed as
 * `sorted`.
 */
export async function completeUpload(uploadId: string): Promise<void> {
  await withDeadlockRetry(() =>
    getDb().transaction(async (tx) => {
      const [upload] = await tx
        .select()
        .from(uploads)
        .where(eq(uploads.id, uploadId))
        .for("update");
      if (!upload) throw new UploadNotFoundError("Upload not found.");
      // A repeated complete re-queues (enqueue merges into the existing job).
      if (upload.state === "sorting") {
        await enqueue("sort_upload", uploadId, 0, undefined, tx);
        return;
      }
      if (upload.state !== "uploading") return;
      const empty = upload.photoCount === 0;
      // Taken after the upload is locked, so a run that waited behind
      // another transaction's lock (or was rerun by withDeadlockRetry) still
      // stamps updatedAt at commit time, not when the wait started.
      const now = new Date();
      await tx
        .update(uploads)
        .set({
          state: empty ? "sorted" : "sorting",
          completedAt: now,
          error: null,
          updatedAt: now,
        })
        .where(eq(uploads.id, uploadId));
      if (!empty) await enqueue("sort_upload", uploadId, 0, undefined, tx);
    }),
  );
}

/**
 * Housekeeping: completes uploads left `uploading` for 24 h with the photos
 * that arrived; marks the ones where nothing arrived `failed` (not deleted,
 * so polling clients see the change). Returns how many were completed.
 */
export async function autoCompleteIdleUploads(
  now: Date = new Date(),
): Promise<number> {
  const db = getDb();
  const cutoff = new Date(now.getTime() - IDLE_UPLOAD_MS);
  const idle = await db
    .select()
    .from(uploads)
    .where(and(eq(uploads.state, "uploading"), lte(uploads.updatedAt, cutoff)));
  let completed = 0;
  for (const upload of idle) {
    if (upload.photoCount === 0) {
      await db
        .update(uploads)
        .set({ state: "failed", error: "No photos arrived.", updatedAt: now })
        .where(
          and(
            eq(uploads.id, upload.id),
            eq(uploads.state, "uploading"),
            eq(uploads.photoCount, 0),
          ),
        );
      continue;
    }
    await completeUpload(upload.id);
    completed++;
  }
  return completed;
}

/** Gate 1 for a whole upload: confirms every grouped item it produced. */
export async function confirmUploadItems(uploadId: string): Promise<number> {
  const db = getDb();
  const [upload] = await db
    .select({ id: uploads.id })
    .from(uploads)
    .where(eq(uploads.id, uploadId));
  if (!upload) throw new UploadNotFoundError("Upload not found.");
  const grouped = await db
    .select({ id: items.id })
    .from(items)
    .where(and(eq(items.uploadId, uploadId), eq(items.stage, "grouped")));
  return confirmItems(grouped.map((r) => r.id));
}
