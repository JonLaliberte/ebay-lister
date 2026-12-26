import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { asc, eq } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { getDb } from "@/lib/server/db";
import { items, jobs, photos, uploads } from "@/lib/server/schema";
import { setProvidersForTest, type Providers } from "@/lib/server/providers";
import { setSetting } from "@/lib/server/settings";
import { drainQueue, resetHandlersForTest } from "@/lib/server/worker";
import { registerAllHandlers } from "@/lib/server/jobs";
import {
  chunk,
  groupsFromSort,
  handle as sortUploadHandle,
  SORT_CHUNK,
} from "@/lib/server/jobs/sort-upload";
import {
  createItem,
  deleteItem,
  getItemPhotoIds,
  getItemRow,
  ItemNotFoundError,
  movePhoto,
  StageError,
} from "@/lib/server/items";
import { runQueuedNow } from "@/lib/server/queue";
import {
  addUploadPhoto,
  completeUpload,
  confirmUploadItems,
  createUpload,
} from "@/lib/server/uploads";
import type { WireImage } from "@/lib/images";
import type { SortResult } from "@/lib/sortPipeline";

describe("groupsFromSort", () => {
  it("maps chunk indices to photo ids, skipping bad and repeated indices", () => {
    const taken = new Set<string>(["p0"]);
    const result: SortResult = {
      groups: [
        { name: " mug ", photoIndices: [0, 1, 2] },
        { name: "hat", photoIndices: [2, 7, -1, 1.5] },
        { name: "", photoIndices: [3] },
      ],
      orphanIndices: [],
    };
    expect(groupsFromSort(["p0", "p1", "p2", "p3"], result, taken)).toEqual([
      { name: "mug", photoIds: ["p1", "p2"] },
      { name: "item", photoIds: ["p3"] },
    ]);
    expect([...taken].sort()).toEqual(["p0", "p1", "p2", "p3"]);
  });

  it("chunks in order", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 100)).toEqual([]);
  });
});

// Photo ids sort in upload order, so the handler's order (created_at, id)
// is the order the test adds them.
const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function jpeg(r: number, g: number, b: number): Promise<Uint8Array> {
  const buf = await sharp({
    create: { width: 640, height: 480, channels: 3, background: { r, g, b } },
  })
    .jpeg()
    .toBuffer();
  return new Uint8Array(buf);
}

const sortCalls: { images: WireImage[]; model?: string }[] = [];
let nextSort: (
  images: WireImage[],
) => SortResult | Promise<SortResult> = () => ({
  groups: [],
  orphanIndices: [],
});
const unused = async (): Promise<never> => {
  throw new Error("not used by sort_upload");
};
const fakeProviders: Providers = {
  sortPhotos: async (images, model) => {
    sortCalls.push({ images, model });
    return nextSort(images);
  },
  analyze: unused,
  prepare: unused,
  comps: unused,
  soldComps: unused,
  review: unused,
  rewrite: unused,
  ebayAccessToken: unused,
  uploadPhotos: unused,
  publish: unused,
  ebayImport: () => { throw new Error("Unexpected eBay import"); },
  liveRecord: unused,
};

describe.skipIf(!hasTestDb)("sort_upload", () => {
  useTestDatabase();
  beforeAll(() => {
    resetHandlersForTest();
    registerAllHandlers();
    setProvidersForTest(fakeProviders);
  });
  afterAll(() => setProvidersForTest(null));
  beforeEach(async () => {
    // A fresh DATA_DIR per test: photo-processing skips re-rendering copies
    // that already exist on disk (Task 5), and these tests reuse literal
    // photo ids across tests, so a shared directory would let one test's
    // successfully-rendered files masquerade as another test's corrupt one.
    process.env.DATA_DIR = fs.mkdtempSync(
      path.join(os.tmpdir(), "lister-sort-"),
    );
    await resetTables();
    sortCalls.length = 0;
  });

  async function uploadWith(photoBytes: Uint8Array[]): Promise<string> {
    const upload = await createUpload();
    for (const [i, b] of photoBytes.entries())
      await addUploadPhoto(upload.id, id(i + 1), b, "image/jpeg");
    await completeUpload(upload.id);
    return upload.id;
  }

  it("sorts an upload into grouped items with SKUs; bad and unplaced photos stay in the inbox", async () => {
    await setSetting("sort_model", "gpt-6-luna");
    nextSort = () => ({
      groups: [
        { name: "blue-mug", photoIndices: [0, 1] },
        { name: "red-hat", photoIndices: [2] },
      ],
      orphanIndices: [3],
    });
    const good = await jpeg(20, 40, 200);
    // Photo 3 is not an image; the other four are.
    const uploadId = await uploadWith([
      good,
      good,
      new Uint8Array(Buffer.from("not a photo")),
      good,
      good,
    ]);

    expect(await drainQueue()).toBe(1);

    expect(sortCalls).toHaveLength(1);
    expect(sortCalls[0].model).toBe("gpt-6-luna");
    expect(sortCalls[0].images).toHaveLength(4);
    expect(sortCalls[0].images[0].mediaType).toBe("image/jpeg");

    const [upload] = await getDb()
      .select()
      .from(uploads)
      .where(eq(uploads.id, uploadId));
    expect(upload.state).toBe("sorted");
    expect(upload.error).toBeNull();

    const created = await getDb()
      .select()
      .from(items)
      .orderBy(asc(items.createdAt), asc(items.sku));
    expect(created.map((i) => [i.name, i.stage, i.uploadId])).toEqual([
      ["blue-mug", "grouped", uploadId],
      ["red-hat", "grouped", uploadId],
    ]);
    expect(new Set(created.map((i) => i.sku)).size).toBe(2);
    for (const item of created) expect(item.sku).toMatch(/^Personal-\d{4,}$/);
    expect(await getItemPhotoIds(created[0].id)).toEqual([id(1), id(2)]);
    expect(await getItemPhotoIds(created[1].id)).toEqual([id(4)]);

    const byId = new Map(
      (await getDb().select().from(photos)).map((p) => [p.id, p]),
    );
    expect(byId.get(id(1))?.position).toBe(0);
    expect(byId.get(id(2))?.position).toBe(1);
    expect(byId.get(id(3))).toMatchObject({ itemId: null, processedAt: null });
    expect(byId.get(id(3))?.error).toBeTruthy();
    expect(byId.get(id(5))).toMatchObject({ itemId: null });
    expect(byId.get(id(5))?.processedAt).not.toBeNull();
  });

  it("fails the upload when no photo can be read", async () => {
    nextSort = vi.fn(() => ({ groups: [], orphanIndices: [] }));
    const uploadId = await uploadWith([new Uint8Array(Buffer.from("junk"))]);
    await drainQueue();
    const [upload] = await getDb()
      .select()
      .from(uploads)
      .where(eq(uploads.id, uploadId));
    expect(upload.state).toBe("failed");
    expect(upload.error).toMatch(/could be read/);
    expect(sortCalls).toHaveLength(0);
  });

  it("confirmUploadItems confirms the upload's grouped items and queues write jobs", async () => {
    nextSort = () => ({
      groups: [
        { name: "a", photoIndices: [0] },
        { name: "b", photoIndices: [1] },
      ],
      orphanIndices: [],
    });
    const good = await jpeg(200, 40, 20);
    const uploadId = await uploadWith([good, good]);
    await drainQueue();

    expect(await confirmUploadItems(uploadId)).toBe(2);

    const rows = await getDb().select().from(items);
    expect(rows.every((r) => r.stage === "writing")).toBe(true);
    const writes = await getDb()
      .select()
      .from(jobs)
      .where(eq(jobs.kind, "write_item"));
    expect(writes.map((j) => j.subjectId).sort()).toEqual(
      rows.map((r) => r.id).sort(),
    );
    for (const job of writes) {
      const row = rows.find((r) => r.id === job.subjectId)!;
      expect(job.subjectRevision).toBe(row.revision);
    }
    // Already confirmed: nothing left to confirm.
    expect(await confirmUploadItems(uploadId)).toBe(0);
  });

  it("leaves a photo where the owner moved it during the sort, and creates no item for a group left empty by that move", async () => {
    const good = await jpeg(5, 5, 5);
    const uploadId = await uploadWith([good, good, good]);
    const otherItemId = await createItem({
      uploadId: null,
      name: "other",
      photoIds: [],
    });
    const [otherBefore] = await getDb()
      .select()
      .from(items)
      .where(eq(items.id, otherItemId));

    nextSort = async () => {
      // The owner moves photo 1 into another item while this (long)
      // sortPhotos call is "in flight" — before sort_upload gets a chance to
      // attach it to the group the model put it in.
      await movePhoto(id(1), otherItemId);
      return {
        groups: [
          { name: "stolen", photoIndices: [0] }, // id(1): moved away meanwhile
          { name: "kept", photoIndices: [1] }, // id(2): still in the inbox
        ],
        orphanIndices: [2],
      };
    };

    expect(await drainQueue()).toBe(1);

    // The "stolen" group had nothing left to attach once id(1) was excluded:
    // no item was created for it.
    const created = await getDb()
      .select()
      .from(items)
      .where(eq(items.uploadId, uploadId));
    expect(created.map((i) => i.name)).toEqual(["kept"]);
    expect(await getItemPhotoIds(created[0].id)).toEqual([id(2)]);

    // The photo stayed exactly where the owner put it. Its one revision bump
    // is from that move itself — the sort's attempt to attach it did not
    // touch it (or its new owner) a second time.
    expect(await getItemPhotoIds(otherItemId)).toEqual([id(1)]);
    const [otherAfter] = await getDb()
      .select()
      .from(items)
      .where(eq(items.id, otherItemId));
    expect(otherAfter.revision).toBe(otherBefore.revision + 1);

    const [upload] = await getDb()
      .select()
      .from(uploads)
      .where(eq(uploads.id, uploadId));
    expect(upload.state).toBe("sorted");
  });

  it("sorts more than SORT_CHUNK photos in two chunks", async () => {
    const totalPhotos = SORT_CHUNK + 1;
    const good = await jpeg(10, 20, 30);
    const upload = await createUpload();
    for (let i = 0; i < totalPhotos; i++)
      await addUploadPhoto(upload.id, id(i + 1), good, "image/jpeg");
    await completeUpload(upload.id);

    nextSort = (images) => ({
      groups: [
        {
          name: `group-of-${images.length}`,
          photoIndices: images.map((_, i) => i),
        },
      ],
      orphanIndices: [],
    });

    expect(await drainQueue()).toBe(1);

    expect(sortCalls).toHaveLength(2);
    expect(sortCalls[0].images).toHaveLength(SORT_CHUNK);
    expect(sortCalls[1].images).toHaveLength(1);

    const created = await getDb().select().from(items);
    expect(created).toHaveLength(2); // one per chunk's group
    const allPhotoIds = (
      await Promise.all(created.map((i) => getItemPhotoIds(i.id)))
    ).flat();
    expect(allPhotoIds).toHaveLength(totalPhotos);
    expect(new Set(allPhotoIds).size).toBe(totalPhotos);
  }, 30_000); // Builds SORT_CHUNK+1 photos: slow on CI runners.

  it("retrying a sort after a mid-run failure creates no duplicate items", async () => {
    const totalPhotos = SORT_CHUNK + 1;
    const good = await jpeg(1, 2, 3);
    const upload = await createUpload();
    for (let i = 0; i < totalPhotos; i++)
      await addUploadPhoto(upload.id, id(i + 1), good, "image/jpeg");
    await completeUpload(upload.id);

    let calls = 0;
    nextSort = (images) => {
      calls++;
      if (calls === 2) throw new Error("simulated crash between chunks");
      return {
        groups: [
          { name: `first-run-${calls}`, photoIndices: images.map((_, i) => i) },
        ],
        orphanIndices: [],
      };
    };

    const [job] = await getDb()
      .select()
      .from(jobs)
      .where(eq(jobs.kind, "sort_upload"));
    await expect(sortUploadHandle(job)).rejects.toThrow(
      "simulated crash between chunks",
    );

    // The first chunk's item was already created and committed before the
    // "crash" on the second chunk — the upload is still `sorting`.
    const afterCrash = await getDb().select().from(items);
    expect(afterCrash).toHaveLength(1);
    const [uploadAfterCrash] = await getDb()
      .select()
      .from(uploads)
      .where(eq(uploads.id, upload.id));
    expect(uploadAfterCrash.state).toBe("sorting");

    // Retry: only the still-inbox (second chunk's) photos are reprocessed.
    nextSort = (images) => ({
      groups: [{ name: "retry", photoIndices: images.map((_, i) => i) }],
      orphanIndices: [],
    });
    await sortUploadHandle(job);

    const afterRetry = await getDb().select().from(items);
    expect(afterRetry).toHaveLength(2); // first chunk's item + the retry's; no duplicate
    const allPhotoIds = (
      await Promise.all(afterRetry.map((i) => getItemPhotoIds(i.id)))
    ).flat();
    expect(allPhotoIds).toHaveLength(totalPhotos);
    expect(new Set(allPhotoIds).size).toBe(totalPhotos); // no photo attached twice
    const [uploadAfterRetry] = await getDb()
      .select()
      .from(uploads)
      .where(eq(uploads.id, upload.id));
    expect(uploadAfterRetry.state).toBe("sorted");
  }, 30_000); // Builds SORT_CHUNK+1 photos: slow on CI runners.
  describe("an upload made for one item", () => {
    // An item holding photo 9 (from an earlier, still-open upload), written
    // and ready to post.
    async function readyItem(): Promise<string> {
      const earlier = await createUpload();
      await addUploadPhoto(earlier.id, id(9), await jpeg(9, 9, 9), "image/jpeg");
      const itemId = await createItem({
        uploadId: earlier.id,
        name: "mug",
        photoIds: [id(9)],
      });
      await getDb()
        .update(items)
        .set({ stage: "ready", listing: JSON.stringify({ title: "Blue mug" }) })
        .where(eq(items.id, itemId));
      return itemId;
    }

    async function uploadFor(
      itemId: string,
      photoBytes: Uint8Array[],
      beforeComplete?: () => Promise<void>,
    ): Promise<string> {
      const upload = await createUpload(itemId);
      expect(upload.itemId).toBe(itemId);
      for (const [i, b] of photoBytes.entries())
        await addUploadPhoto(upload.id, id(i + 1), b, "image/jpeg");
      await beforeComplete?.();
      await completeUpload(upload.id);
      return upload.id;
    }

    const uploadRow = async (uploadId: string) =>
      (await getDb().select().from(uploads).where(eq(uploads.id, uploadId)))[0];

    it("adds the readable photos to the end of the item without sorting; a written item goes back to grouped", async () => {
      const itemId = await readyItem();
      const before = await getItemRow(itemId);
      const good = await jpeg(20, 40, 200);
      const uploadId = await uploadFor(itemId, [
        good,
        new Uint8Array(Buffer.from("not a photo")),
        good,
      ]);

      await drainQueue();

      expect(sortCalls).toHaveLength(0);
      expect(await getItemPhotoIds(itemId)).toEqual([id(9), id(1), id(3)]);
      const after = await getItemRow(itemId);
      expect(after).toMatchObject({ stage: "grouped", listing: null });
      expect(after!.revision).toBe(before!.revision + 1);
      expect(await getDb().select().from(items)).toHaveLength(1);
      expect(await uploadRow(uploadId)).toMatchObject({ state: "sorted", error: null });
      const [bad] = await getDb().select().from(photos).where(eq(photos.id, id(2)));
      expect(bad.itemId).toBeNull();
    });

    it("waits while the item is being written, then adds the photos", async () => {
      const itemId = await readyItem();
      const uploadId = await uploadFor(itemId, [await jpeg(1, 2, 3)], () =>
        getDb().update(items).set({ stage: "writing" }).where(eq(items.id, itemId)).then(() => {}),
      );

      await drainQueue();
      expect(await uploadRow(uploadId)).toMatchObject({ state: "sorting" });
      expect(await getItemPhotoIds(itemId)).toEqual([id(9)]);

      await getDb().update(items).set({ stage: "ready" }).where(eq(items.id, itemId));
      await runQueuedNow("sort_upload");
      await drainQueue();
      expect(await uploadRow(uploadId)).toMatchObject({ state: "sorted" });
      expect(await getItemPhotoIds(itemId)).toEqual([id(9), id(1)]);
    });

    it("leaves the photos in the inbox and fails the upload when the item was deleted", async () => {
      const itemId = await readyItem();
      const uploadId = await uploadFor(itemId, [await jpeg(1, 2, 3)], () =>
        deleteItem(itemId),
      );

      await drainQueue();

      const upload = await uploadRow(uploadId);
      expect(upload.state).toBe("failed");
      expect(upload.error).toMatch(/deleted or posted/);
      const [photo] = await getDb().select().from(photos).where(eq(photos.id, id(1)));
      expect(photo.itemId).toBeNull();
      expect(sortCalls).toHaveLength(0);
    });

    it("can't be started for an unknown or posted item", async () => {
      await expect(createUpload("no-such-item")).rejects.toThrow(ItemNotFoundError);
      const itemId = await readyItem();
      await getDb().update(items).set({ stage: "posted" }).where(eq(items.id, itemId));
      await expect(createUpload(itemId)).rejects.toThrow(StageError);
    });
  });
});
