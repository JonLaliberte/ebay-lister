import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { getDb } from "@/lib/server/db";
import { items, jobs, photos, uploads } from "@/lib/server/schema";
import { createItem, getItemRow, getPhotoRow, movePhoto, StageError } from "@/lib/server/items";
import { putOriginal, putVariant, readOriginal, readVariant } from "@/lib/server/photo-store";
import { withDeadlockRetry } from "@/lib/server/tx";
import { enqueue } from "@/lib/server/queue";
import {
  addUploadPhoto,
  autoCompleteIdleUploads,
  completeUpload,
  createUpload,
  removeUploadPhoto,
  InvalidUploadPhotoError,
  PhotoClaimedError,
  MAX_PHOTO_BYTES,
  PhotoTooLargeError,
  UploadClosedError,
  UploadNotFoundError,
  UploadPhotoMovedError,
} from "@/lib/server/uploads";

// Wraps the real enqueue so most tests are unaffected; individual tests can
// override it with mockImplementationOnce to simulate a failure.
vi.mock("@/lib/server/queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/queue")>();
  return { ...actual, enqueue: vi.fn(actual.enqueue) };
});

vi.mock("@/lib/server/tx", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/tx")>();
  return { ...actual, withDeadlockRetry: vi.fn(actual.withDeadlockRetry) };
});
vi.mock("@/lib/server/photo-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/photo-store")>();
  return { ...actual, putOriginal: vi.fn(actual.putOriginal) };
});

const PHOTO_A = "00000000-0000-4000-8000-00000000000a";
const PHOTO_B = "00000000-0000-4000-8000-00000000000b";
const bytes = (s: string) => new Uint8Array(Buffer.from(s));

async function upload(id: string) {
  const [row] = await getDb().select().from(uploads).where(eq(uploads.id, id));
  return row;
}

describe.skipIf(!hasTestDb)("uploads", () => {
  useTestDatabase();
  beforeAll(() => {
    process.env.DATA_DIR = fs.mkdtempSync(
      path.join(os.tmpdir(), "lister-uploads-"),
    );
  });
  beforeEach(resetTables);

  it("createUpload starts an empty upload", async () => {
    const view = await createUpload();
    expect(view).toMatchObject({ state: "uploading", photoCount: 0 });
    expect((await upload(view.id)).state).toBe("uploading");
  });

  it("stores the original and a photo row in the inbox", async () => {
    const { id } = await createUpload();
    await addUploadPhoto(id, PHOTO_A, bytes("jpeg-1"), "image/jpeg");
    const [photo] = await getDb()
      .select()
      .from(photos)
      .where(eq(photos.id, PHOTO_A));
    expect(photo).toMatchObject({
      uploadId: id,
      itemId: null,
      mediaType: "image/jpeg",
      processedAt: null,
    });
    expect((await readOriginal(PHOTO_A))?.toString()).toBe("jpeg-1");
    expect((await upload(id)).photoCount).toBe(1);
  });

  it("a re-sent PUT for the same photo is idempotent", async () => {
    const { id } = await createUpload();
    await addUploadPhoto(id, PHOTO_A, bytes("partial"), "image/jpeg");
    await addUploadPhoto(id, PHOTO_A, bytes("complete"), "image/heic");
    const rows = await getDb()
      .select()
      .from(photos)
      .where(eq(photos.uploadId, id));
    expect(rows).toHaveLength(1);
    expect(rows[0].mediaType).toBe("image/heic");
    expect((await readOriginal(PHOTO_A))?.toString()).toBe("complete");
    expect((await upload(id)).photoCount).toBe(1);
  });

  it("removes a sent photo once and closes an empty upload without sorting", async () => {
    const { id } = await createUpload();
    await addUploadPhoto(id, PHOTO_A, bytes("original"), "image/jpeg");
    await removeUploadPhoto(id, PHOTO_A);
    await removeUploadPhoto(id, PHOTO_A);
    const [removed] = await getDb().select().from(photos).where(eq(photos.id, PHOTO_A));
    expect(removed.removedAt).toBeInstanceOf(Date);
    expect((await upload(id)).photoCount).toBe(0);
    await completeUpload(id);
    expect((await upload(id)).state).toBe("sorted");
    await expect(removeUploadPhoto(id, PHOTO_A)).rejects.toBeInstanceOf(UploadClosedError);
  });

  it("rejects a PUT overtaken by removal before any bytes are stored", async () => {
    const { id } = await createUpload();
    vi.mocked(withDeadlockRetry).mockImplementationOnce(async (fn) => {
      await removeUploadPhoto(id, PHOTO_B);
      return fn();
    });
    await expect(addUploadPhoto(id, PHOTO_B, bytes("late"), "image/jpeg"))
      .rejects.toThrow("That photo was removed.");
    expect((await upload(id)).photoCount).toBe(0);
    expect(await readOriginal(PHOTO_B)).toBeNull();
  });

  it("refuses to remove a photo from a different batch or a posted listing", async () => {
    const itemId = await createItem({ uploadId: null, name: "mug", photoIds: [] });
    const { id } = await createUpload(itemId);
    const other = await createUpload();
    await addUploadPhoto(id, PHOTO_A, bytes("original"), "image/jpeg");
    await expect(removeUploadPhoto(other.id, PHOTO_A)).rejects.toBeInstanceOf(PhotoClaimedError);
    await getDb().update(items).set({ stage: "posted" }).where(eq(items.id, itemId));
    await expect(removeUploadPhoto(id, PHOTO_A)).rejects.toBeInstanceOf(StageError);
    expect((await upload(id)).photoCount).toBe(1);
  });

  it.each([false, true])("preserves another listing's photo for a listing upload: %s", async (forListing) => {
    const makeItem = (name: string) => createItem({ uploadId: null, name, photoIds: [] });
    const target = forListing ? await makeItem("original destination") : null;
    const other = await makeItem("another listing");
    const { id } = await createUpload(target);
    await addUploadPhoto(id, PHOTO_A, bytes("original"), "image/jpeg");
    await movePhoto(PHOTO_A, other);
    const before = await getItemRow(other);

    await expect(removeUploadPhoto(id, PHOTO_A)).rejects.toBeInstanceOf(UploadPhotoMovedError);
    expect(await getPhotoRow(PHOTO_A)).toMatchObject({ itemId: other, removedAt: null });
    expect(await getItemRow(other)).toEqual(before);
    expect((await upload(id)).photoCount).toBe(1);
  });

  it("a PUT overtaken by completion leaves the original and variants intact", async () => {
    const { id } = await createUpload();
    await addUploadPhoto(id, PHOTO_A, bytes("saved"), "image/jpeg");
    // Close in the gap after the unlocked pre-check, before the locked check.
    vi.mocked(withDeadlockRetry).mockImplementationOnce(async (fn) => {
      await completeUpload(id);
      await putVariant(PHOTO_A, "preview", Buffer.from("saved-preview"));
      return fn();
    });

    await expect(
      addUploadPhoto(id, PHOTO_A, bytes("late-replacement"), "image/png"),
    ).rejects.toBeInstanceOf(UploadClosedError);

    expect((await readOriginal(PHOTO_A))?.toString()).toBe("saved");
    expect((await readVariant(PHOTO_A, "preview"))?.toString()).toBe("saved-preview");
    const [photo] = await getDb().select().from(photos).where(eq(photos.id, PHOTO_A));
    expect(photo.mediaType).toBe("image/jpeg");
    expect((await upload(id)).state).toBe("sorting");
  });

  it("a photo id claimed after the pre-check cannot overwrite another upload", async () => {
    const first = await createUpload();
    const second = await createUpload();
    vi.mocked(withDeadlockRetry).mockImplementationOnce(async (fn) => {
      await addUploadPhoto(second.id, PHOTO_B, bytes("winner"), "image/jpeg");
      return fn();
    });

    await expect(
      addUploadPhoto(first.id, PHOTO_B, bytes("loser"), "image/png"),
    ).rejects.toBeInstanceOf(InvalidUploadPhotoError);
    expect((await readOriginal(PHOTO_B))?.toString()).toBe("winner");
    expect((await upload(first.id)).photoCount).toBe(0);
    expect((await upload(second.id)).photoCount).toBe(1);
  });

  it("a disk failure rolls back the photo row and upload count", async () => {
    const { id } = await createUpload();
    vi.mocked(putOriginal).mockRejectedValueOnce(new Error("disk full"));
    await expect(
      addUploadPhoto(id, PHOTO_A, bytes("x"), "image/jpeg"),
    ).rejects.toThrow("disk full");
    expect(await getDb().select().from(photos)).toHaveLength(0);
    expect((await upload(id)).photoCount).toBe(0);
  });

  it("rejects bad ids, empty and oversized photos, and unknown uploads", async () => {
    const { id } = await createUpload();
    await expect(
      addUploadPhoto(id, "../evil", bytes("x"), "image/jpeg"),
    ).rejects.toBeInstanceOf(InvalidUploadPhotoError);
    await expect(
      addUploadPhoto(id, PHOTO_A, new Uint8Array(0), "image/jpeg"),
    ).rejects.toBeInstanceOf(InvalidUploadPhotoError);
    await expect(
      addUploadPhoto(
        id,
        PHOTO_A,
        new Uint8Array(MAX_PHOTO_BYTES + 1),
        "image/jpeg",
      ),
    ).rejects.toBeInstanceOf(PhotoTooLargeError);
    await expect(
      addUploadPhoto("nope", PHOTO_A, bytes("x"), "image/jpeg"),
    ).rejects.toBeInstanceOf(UploadNotFoundError);
    const other = await createUpload();
    await addUploadPhoto(other.id, PHOTO_B, bytes("x"), "image/jpeg");
    await expect(
      addUploadPhoto(id, PHOTO_B, bytes("x"), "image/jpeg"),
    ).rejects.toBeInstanceOf(PhotoClaimedError);
  });

  it("completeUpload moves to sorting and queues one sort_upload", async () => {
    const { id } = await createUpload();
    await addUploadPhoto(id, PHOTO_A, bytes("x"), "image/jpeg");
    await completeUpload(id);
    await completeUpload(id); // repeated: still one job
    const row = await upload(id);
    expect(row.state).toBe("sorting");
    expect(row.completedAt).not.toBeNull();
    const queued = await getDb()
      .select()
      .from(jobs)
      .where(eq(jobs.subjectId, id));
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ kind: "sort_upload", state: "queued" });
    await expect(
      addUploadPhoto(id, PHOTO_B, bytes("x"), "image/jpeg"),
    ).rejects.toBeInstanceOf(UploadClosedError);
  });

  it("completing an empty upload closes it without a sort", async () => {
    const { id } = await createUpload();
    await completeUpload(id);
    expect((await upload(id)).state).toBe("sorted");
    expect(await getDb().select().from(jobs)).toHaveLength(0);
  });

  it("auto-completes uploads idle for 24 hours and fails empty ones", async () => {
    const idle = await createUpload();
    await addUploadPhoto(idle.id, PHOTO_A, bytes("x"), "image/jpeg");
    const empty = await createUpload();
    const fresh = await createUpload();
    await addUploadPhoto(fresh.id, PHOTO_B, bytes("x"), "image/jpeg");
    const now = new Date();
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000 - 1000);
    for (const id of [idle.id, empty.id])
      await getDb()
        .update(uploads)
        .set({ updatedAt: dayAgo })
        .where(eq(uploads.id, id));

    expect(await autoCompleteIdleUploads(now)).toBe(1);

    expect((await upload(idle.id)).state).toBe("sorting");
    // Marked failed (not deleted) so an open page sees the change on its next poll.
    expect((await upload(empty.id)).state).toBe("failed");
    expect((await upload(empty.id)).error).toBe("No photos arrived.");
    expect((await upload(fresh.id)).state).toBe("uploading");
    const queued = await getDb().select().from(jobs);
    expect(queued.map((j) => j.subjectId)).toEqual([idle.id]);
  });

  it("rolls back completeUpload's stage move when enqueue fails, leaving the upload uploading", async () => {
    const { id } = await createUpload();
    await addUploadPhoto(id, PHOTO_A, bytes("x"), "image/jpeg");
    vi.mocked(enqueue).mockImplementationOnce(() => {
      throw new Error("boom");
    });

    await expect(completeUpload(id)).rejects.toThrow("boom");

    expect((await upload(id)).state).toBe("uploading");
    expect(await getDb().select().from(jobs)).toHaveLength(0);
  });
});
