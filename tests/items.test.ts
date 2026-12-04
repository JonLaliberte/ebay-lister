import crypto from "node:crypto";
import mysql from "mysql2/promise";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { getDb } from "@/lib/server/db";
import { deletedItems, items, jobs, photos } from "@/lib/server/schema";
import { toJson } from "@/lib/server/json";
import { StaleJobError, enqueue } from "@/lib/server/queue";
import {
  ItemBusyError,
  ItemConflictError,
  ItemNotFoundError,
  PhotoNotFoundError,
  StageError,
  applyStage,
  confirmItems,
  createItem,
  deleteItem,
  getItemPhotoIds,
  getItemRow,
  movePhoto,
  setItemFields,
  updateItem,
  updatePhoto,
} from "@/lib/server/items";

// Wraps the real enqueue so most tests are unaffected; individual tests can
// override it with mockImplementationOnce to simulate a failure.
vi.mock("@/lib/server/queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/queue")>();
  return { ...actual, enqueue: vi.fn(actual.enqueue) };
});

async function addPhoto(): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date();
  await getDb().insert(photos).values({
    id,
    uploadId: "upload-1",
    mediaType: "image/jpeg",
    processedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

async function photoRow(id: string) {
  const [row] = await getDb().select().from(photos).where(eq(photos.id, id));
  return row;
}

async function item(id: string) {
  const row = await getItemRow(id);
  if (!row) throw new Error(`item ${id} missing`);
  return row;
}

// An item that went through write + prepare: listing, preparation, comps
// and eBay picture URLs all set, stage ready.
async function writtenItem(photoCount = 2): Promise<string> {
  const photoIds: string[] = [];
  for (let i = 0; i < photoCount; i++) photoIds.push(await addPhoto());
  const id = await createItem({ uploadId: "upload-1", name: "mug", photoIds });
  await applyStage(id, "confirm");
  await applyStage(id, "written_ready", {
    listing: toJson({ title: "Blue mug", description: "A mug." }),
    preparation: toJson({ categoryId: "1" }),
  });
  await setItemFields(id, {
    comps: toJson({
      ok: true,
      query: "mug",
      count: 3,
      confidence: 70,
      basis: "x",
    }),
    compsStatus: "ready",
    imageUrls: toJson(["https://i.ebayimg.com/1.jpg"]),
    uploadedPhotoIds: toJson(photoIds),
  });
  return id;
}

describe.skipIf(!hasTestDb)("items", () => {
  useTestDatabase();
  beforeEach(resetTables);

  describe("createItem", () => {
    it("allocates a new SKU per item and positions photos from 0", async () => {
      const [a, b] = [await addPhoto(), await addPhoto()];
      const first = await createItem({
        uploadId: "upload-1",
        name: "mug",
        photoIds: [a, b],
      });
      const second = await createItem({
        uploadId: null,
        name: "hat",
        photoIds: [],
      });

      const one = await item(first);
      const two = await item(second);
      expect(one.stage).toBe("grouped");
      expect(one.sku).toMatch(/^Personal-\d{4,}$/);
      expect(two.sku).toMatch(/^Personal-\d{4,}$/);
      expect(one.sku).not.toBe(two.sku);
      // Attaching the initial photos is not an edit to an existing item —
      // it must not run the revision up to the photo count.
      expect(one.revision).toBe(0);
      expect(two.revision).toBe(0);
      expect(await getItemPhotoIds(first)).toEqual([a, b]);
      expect((await photoRow(a)).position).toBe(0);
      expect((await photoRow(b)).position).toBe(1);
    });

    it("skips removed photos", async () => {
      const [a, b] = [await addPhoto(), await addPhoto()];
      await updatePhoto(a, { removed: true });
      const id = await createItem({
        uploadId: null,
        name: "mug",
        photoIds: [a, b],
      });
      expect(await getItemPhotoIds(id)).toEqual([b]);
    });

    it("pulls photos from another item in the same transaction, resetting it like a move", async () => {
      const id = await writtenItem(2);
      const [first, second] = await getItemPhotoIds(id);
      const before = await item(id);

      const newId = await createItem({
        uploadId: null,
        name: "split",
        photoIds: [first],
      });

      expect(await getItemPhotoIds(newId)).toEqual([first]);
      expect((await item(newId)).revision).toBe(0);
      const after = await item(id);
      expect(after.stage).toBe("grouped");
      expect(after.listing).toBeNull();
      expect(after.revision).toBe(before.revision + 1);
      expect(await getItemPhotoIds(id)).toEqual([second]);
    });

    it("fails atomically — no item and no moved photo — when a photo can't be attached", async () => {
      const a = await addPhoto();
      const busyId = await createItem({
        uploadId: null,
        name: "busy",
        photoIds: [a],
      });
      await applyStage(busyId, "confirm"); // now writing: its photo can't move

      await expect(
        createItem({ uploadId: null, name: "new", photoIds: [a] }),
      ).rejects.toBeInstanceOf(ItemBusyError);

      const all = await getDb().select().from(items);
      expect(all.map((r) => r.id)).toEqual([busyId]);
      expect((await photoRow(a)).itemId).toBe(busyId);
    });

    it("fails atomically when one of several photos can't be attached, leaving the others untouched", async () => {
      const [a, b] = [await addPhoto(), await addPhoto()];
      const okSourceId = await createItem({
        uploadId: null,
        name: "ok-source",
        photoIds: [a],
      });
      const okSourceBefore = await item(okSourceId);
      const busySourceId = await createItem({
        uploadId: null,
        name: "busy-source",
        photoIds: [b],
      });
      await applyStage(busySourceId, "confirm"); // now writing: b can't move

      await expect(
        createItem({ uploadId: null, name: "new", photoIds: [a, b] }),
      ).rejects.toBeInstanceOf(ItemBusyError);

      // No new item, and the first (otherwise-movable) photo's source is
      // completely untouched — the failure on the second photo is caught
      // before any row is written.
      const all = await getDb().select().from(items);
      expect(all.map((r) => r.id).sort()).toEqual(
        [okSourceId, busySourceId].sort(),
      );
      expect((await photoRow(a)).itemId).toBe(okSourceId);
      expect((await photoRow(a)).position).toBe(0);
      const okSourceAfter = await item(okSourceId);
      expect(okSourceAfter.revision).toBe(okSourceBefore.revision);
      expect(await getItemPhotoIds(okSourceId)).toEqual([a]);
    });

    it("dedupes photo ids, keeping the first occurrence with no position gap or extra revision bump", async () => {
      const [a, b] = [await addPhoto(), await addPhoto()];
      const id = await createItem({
        uploadId: null,
        name: "mug",
        photoIds: [a, b, a],
      });
      expect(await getItemPhotoIds(id)).toEqual([a, b]);
      expect((await photoRow(a)).position).toBe(0);
      expect((await photoRow(b)).position).toBe(1);
      expect((await item(id)).revision).toBe(0);
    });

    it("stamps updatedAt after every lock is acquired, not when the wait for a source item's lock started", async () => {
      const a = await addPhoto();
      const sourceId = await createItem({
        uploadId: null,
        name: "source",
        photoIds: [a],
      });

      // Hold the source item's row lock from a second connection well past
      // the poll overlap window (2s). If `now` were captured before waiting
      // for this lock (the bug), the committed stamps would land before
      // `releasedAt` and a poll started right after the lock is released
      // could miss the change.
      const conn = await mysql.createConnection({
        uri: process.env.DATABASE_URL!,
      });
      let releasedAt: Date;
      let newId: string;
      try {
        await conn.beginTransaction();
        await conn.query("SELECT * FROM items WHERE id = ? FOR UPDATE", [
          sourceId,
        ]);

        const createPromise = createItem({
          uploadId: null,
          name: "new",
          photoIds: [a],
        });
        await new Promise((resolve) => setTimeout(resolve, 2500));
        releasedAt = new Date();
        await conn.commit();

        newId = await createPromise;
      } finally {
        await conn.end();
      }

      const newRow = await item(newId);
      const sourceRow = await item(sourceId);
      const photo = await photoRow(a);
      expect(newRow.createdAt.getTime()).toBeGreaterThanOrEqual(
        releasedAt.getTime(),
      );
      expect(newRow.updatedAt.getTime()).toBeGreaterThanOrEqual(
        releasedAt.getTime(),
      );
      expect(sourceRow.updatedAt.getTime()).toBeGreaterThanOrEqual(
        releasedAt.getTime(),
      );
      expect(photo.updatedAt.getTime()).toBeGreaterThanOrEqual(
        releasedAt.getTime(),
      );
    }, 10_000);

    describe("onlyFromInbox (the sort's attach mode)", () => {
      it("leaves a photo where it is if it was claimed by another item meanwhile, instead of stealing it back", async () => {
        const [a, b] = [await addPhoto(), await addPhoto()];
        const otherId = await createItem({
          uploadId: null,
          name: "other",
          photoIds: [a],
        });
        const otherBefore = await item(otherId);

        const id = await createItem(
          { uploadId: null, name: "sorted", photoIds: [a, b] },
          { onlyFromInbox: true },
        );

        expect(await getItemPhotoIds(id!)).toEqual([b]);
        // The other item is completely untouched — not reset, not renumbered,
        // not revision-bumped — because `a` was never treated as "moving".
        expect(await getItemPhotoIds(otherId)).toEqual([a]);
        const otherAfter = await item(otherId);
        expect(otherAfter.revision).toBe(otherBefore.revision);
        expect(otherAfter.updatedAt.getTime()).toBe(
          otherBefore.updatedAt.getTime(),
        );
      });

      it("creates no item when every requested photo was claimed or removed meanwhile", async () => {
        const [a, b] = [await addPhoto(), await addPhoto()];
        await createItem({ uploadId: null, name: "other", photoIds: [a] });
        await updatePhoto(b, { removed: true });

        const id = await createItem(
          { uploadId: null, name: "sorted", photoIds: [a, b] },
          { onlyFromInbox: true },
        );

        expect(id).toBeNull();
        const all = await getDb().select().from(items);
        expect(all.map((r) => r.name)).toEqual(["other"]);
      });

      it("still attaches every photo that is genuinely in the inbox", async () => {
        const [a, b] = [await addPhoto(), await addPhoto()];
        const id = await createItem(
          { uploadId: null, name: "sorted", photoIds: [a, b] },
          { onlyFromInbox: true },
        );
        expect(await getItemPhotoIds(id!)).toEqual([a, b]);
      });
    });
  });

  describe("updateItem", () => {
    it("saves changes and returns the next revision", async () => {
      const id = await createItem({
        uploadId: null,
        name: "mug",
        photoIds: [],
      });
      const revision = await updateItem(id, 0, "save-1", {
        name: "blue mug",
        locationNote: "Shelf B",
      });
      expect(revision).toBe(1);
      const row = await item(id);
      expect(row.name).toBe("blue mug");
      expect(row.locationNote).toBe("Shelf B");
      expect(row.revision).toBe(1);
      expect(row.lastSaveId).toBe("save-1");
    });

    it("refuses a stale revision", async () => {
      const id = await createItem({
        uploadId: null,
        name: "mug",
        photoIds: [],
      });
      await updateItem(id, 0, "save-1", { name: "a" });
      await expect(
        updateItem(id, 0, "save-2", { name: "b" }),
      ).rejects.toBeInstanceOf(ItemConflictError);
      expect((await item(id)).name).toBe("a");
    });

    it("replays a repeated saveId without applying it again", async () => {
      const id = await createItem({
        uploadId: null,
        name: "mug",
        photoIds: [],
      });
      expect(await updateItem(id, 0, "save-1", { name: "a" })).toBe(1);
      // Same request retried after a lost reply: stale revision, same saveId.
      expect(await updateItem(id, 0, "save-1", { name: "a" })).toBe(1);
      expect((await item(id)).revision).toBe(1);
    });

    it("refuses edits while a job owns the item", async () => {
      const id = await createItem({
        uploadId: null,
        name: "mug",
        photoIds: [],
      });
      await applyStage(id, "confirm");
      await expect(
        updateItem(id, 0, "save-1", { name: "a" }),
      ).rejects.toBeInstanceOf(ItemBusyError);
    });

    it("marks comps stale but keeps them when the listing changes", async () => {
      const id = await writtenItem();
      const row = await item(id);
      await updateItem(id, row.revision, "save-1", {
        listing: { title: "Blue mug, large", description: "A mug." },
      });
      const after = await item(id);
      expect(after.compsStatus).toBe("stale");
      expect(after.comps).toBe(row.comps);
    });

    it("leaves compsStatus unchanged when a listing is edited before comps were ever checked", async () => {
      const id = await createItem({
        uploadId: null,
        name: "mug",
        photoIds: [],
      });
      await updateItem(id, 0, "save-1", {
        listing: { title: "Mug", description: "d" },
      });
      const row = await item(id);
      expect(row.compsStatus).toBeNull();
    });

    it("treats an empty change set as a no-op: no revision bump, no saveId recorded", async () => {
      const id = await createItem({
        uploadId: null,
        name: "mug",
        photoIds: [],
      });
      const revision = await updateItem(id, 0, "save-1", {});
      expect(revision).toBe(0);
      const row = await item(id);
      expect(row.revision).toBe(0);
      expect(row.lastSaveId).toBeNull();
      // A real edit afterward still works with the unchanged revision.
      expect(await updateItem(id, 0, "save-2", { name: "renamed" })).toBe(1);
    });

    it("lets a posted item change only cross-listing and location", async () => {
      const id = await writtenItem();
      await applyStage(id, "post");
      await applyStage(id, "posted");
      const { revision } = await item(id);
      await expect(
        updateItem(id, revision, "save-1", { name: "renamed" }),
      ).rejects.toBeInstanceOf(StageError);
      await expect(
        updateItem(id, revision, "save-2", {
          crossList: { poshmark: { status: "listed" } },
        }),
      ).resolves.toBe(revision + 1);
    });

    it("throws ItemNotFoundError for an unknown item", async () => {
      await expect(
        updateItem("nope", 0, "s", { name: "a" }),
      ).rejects.toBeInstanceOf(ItemNotFoundError);
    });
  });

  describe("revision rule", () => {
    it("comps-only setItemFields does not bump the revision", async () => {
      const id = await createItem({
        uploadId: null,
        name: "mug",
        photoIds: [],
      });
      const row = await setItemFields(
        id,
        {
          comps: toJson({
            ok: false,
            query: "",
            count: 0,
            confidence: 0,
            basis: "",
          }),
          compsStatus: "unavailable",
        },
        { expectedRevision: 0 },
      );
      expect(row.revision).toBe(0);
      expect(row.compsStatus).toBe("unavailable");
    });

    it("a job writing the listing bumps the revision", async () => {
      const id = await createItem({
        uploadId: null,
        name: "mug",
        photoIds: [],
      });
      const row = await setItemFields(id, {
        listing: toJson({ title: "t", description: "d" }),
      });
      expect(row.revision).toBe(1);
    });

    it("stage-only moves do not bump the revision", async () => {
      const id = await createItem({
        uploadId: null,
        name: "mug",
        photoIds: [],
      });
      const row = await applyStage(id, "confirm");
      expect(row.stage).toBe("writing");
      expect(row.revision).toBe(0);
    });

    it("applyStage refuses a stale revision and a forbidden move", async () => {
      const id = await createItem({
        uploadId: null,
        name: "mug",
        photoIds: [],
      });
      await updateItem(id, 0, "save-1", { name: "a" });
      await expect(applyStage(id, "confirm", {}, 0)).rejects.toBeInstanceOf(
        StaleJobError,
      );
      await expect(applyStage(id, "posted")).rejects.toBeInstanceOf(StageError);
      expect((await item(id)).stage).toBe("grouped");
    });

    it("setItemFields refuses a stale expectedRevision without writing", async () => {
      const id = await createItem({
        uploadId: null,
        name: "mug",
        photoIds: [],
      });
      await updateItem(id, 0, "save-1", { name: "a" });
      await expect(
        setItemFields(id, { compsStatus: "ready" }, { expectedRevision: 0 }),
      ).rejects.toBeInstanceOf(StaleJobError);
      expect((await item(id)).compsStatus).toBeNull();
      await expect(
        setItemFields(
          "nope",
          { compsStatus: "ready" },
          { expectedRevision: 0 },
        ),
      ).rejects.toBeInstanceOf(ItemNotFoundError);
    });
  });

  describe("movePhoto", () => {
    it("resets a written item that loses a photo", async () => {
      const id = await writtenItem(2);
      const before = await item(id);
      const [first, second] = await getItemPhotoIds(id);

      await movePhoto(first, null);

      const after = await item(id);
      expect(after.stage).toBe("grouped");
      expect(after.listing).toBeNull();
      expect(after.preparation).toBeNull();
      expect(after.comps).toBeNull();
      expect(after.compsStatus).toBeNull();
      expect(after.imageUrls).toBeNull();
      expect(after.uploadedPhotoIds).toBeNull();
      expect(after.revision).toBe(before.revision + 1);
      expect(await getItemPhotoIds(id)).toEqual([second]);
      expect((await photoRow(second)).position).toBe(0);
      expect((await photoRow(first)).itemId).toBeNull();
    });

    it("moves between items, renumbering both", async () => {
      const [a, b, c] = [await addPhoto(), await addPhoto(), await addPhoto()];
      const one = await createItem({
        uploadId: null,
        name: "one",
        photoIds: [a, b],
      });
      const two = await createItem({
        uploadId: null,
        name: "two",
        photoIds: [c],
      });
      const revTwo = (await item(two)).revision;

      await movePhoto(a, two, 0);

      expect(await getItemPhotoIds(one)).toEqual([b]);
      expect(await getItemPhotoIds(two)).toEqual([a, c]);
      expect((await photoRow(b)).position).toBe(0);
      expect((await photoRow(a)).position).toBe(0);
      expect((await photoRow(c)).position).toBe(1);
      expect((await item(two)).revision).toBe(revTwo + 1);
    });

    it("reorders within an item without resetting its listing", async () => {
      const id = await writtenItem(3);
      const [a, b, c] = await getItemPhotoIds(id);
      const before = await item(id);

      await movePhoto(c, id, 0);

      const after = await item(id);
      expect(await getItemPhotoIds(id)).toEqual([c, a, b]);
      expect(after.stage).toBe("ready");
      expect(after.listing).not.toBeNull();
      expect(after.imageUrls).toBeNull();
      expect(after.uploadedPhotoIds).toBeNull();
      expect(after.revision).toBe(before.revision + 1);
    });

    it("pulls an inbox photo into an item", async () => {
      const [a, b] = [await addPhoto(), await addPhoto()];
      const id = await createItem({
        uploadId: null,
        name: "one",
        photoIds: [a],
      });
      await movePhoto(b, id);
      expect(await getItemPhotoIds(id)).toEqual([a, b]);
    });

    it("refuses to change a busy item's photos", async () => {
      const a = await addPhoto();
      const id = await createItem({
        uploadId: null,
        name: "one",
        photoIds: [a],
      });
      await applyStage(id, "confirm");
      await expect(movePhoto(a, null)).rejects.toBeInstanceOf(ItemBusyError);
      expect((await photoRow(a)).itemId).toBe(id);
    });

    it("throws PhotoNotFoundError for an unknown photo", async () => {
      await expect(movePhoto("nope", null)).rejects.toBeInstanceOf(
        PhotoNotFoundError,
      );
    });

    it("stamps updatedAt after the item lock is acquired, not when the wait for it started", async () => {
      const a = await addPhoto();
      const id = await createItem({
        uploadId: null,
        name: "one",
        photoIds: [a],
      });

      // Hold the item row lock from a second connection well past the poll
      // overlap window (2s). If `now` were captured before waiting for this
      // lock (the bug), the committed updatedAt would land before
      // `releasedAt` and a poll started right after the lock is released
      // could miss the change.
      const conn = await mysql.createConnection({
        uri: process.env.DATABASE_URL!,
      });
      let releasedAt: Date;
      try {
        await conn.beginTransaction();
        await conn.query("SELECT * FROM items WHERE id = ? FOR UPDATE", [id]);

        const movePromise = movePhoto(a, null);
        await new Promise((resolve) => setTimeout(resolve, 2500));
        releasedAt = new Date();
        await conn.commit();

        await movePromise;
      } finally {
        await conn.end();
      }

      const after = await photoRow(a);
      expect(after.updatedAt.getTime()).toBeGreaterThanOrEqual(
        releasedAt.getTime(),
      );
    }, 10_000);
  });

  describe("updatePhoto", () => {
    it("removing a photo detaches it and resets its written item", async () => {
      const id = await writtenItem(2);
      const [first, second] = await getItemPhotoIds(id);
      await updatePhoto(first, { removed: true });

      const removed = await photoRow(first);
      expect(removed.removedAt).not.toBeNull();
      expect(removed.itemId).toBeNull();
      expect(await getItemPhotoIds(id)).toEqual([second]);
      expect((await item(id)).stage).toBe("grouped");
      // Removing twice is harmless.
      await expect(
        updatePhoto(first, { removed: true }),
      ).resolves.toBeUndefined();
    });

    it("saves analysisSelected without touching the item", async () => {
      const id = await writtenItem(1);
      const [photo] = await getItemPhotoIds(id);
      const before = await item(id);
      await updatePhoto(photo, { analysisSelected: false });
      expect((await photoRow(photo)).analysisSelected).toBe(false);
      expect((await item(id)).revision).toBe(before.revision);
    });
  });

  describe("deleteItem", () => {
    it("returns photos to the inbox and logs the deletion", async () => {
      const a = await addPhoto();
      const id = await createItem({
        uploadId: null,
        name: "one",
        photoIds: [a],
      });
      await confirmItems([id]);
      await applyStage(id, "write_failed", { error: "boom" });

      await deleteItem(id);

      expect(await getItemRow(id)).toBeNull();
      expect((await photoRow(a)).itemId).toBeNull();
      const logged = await getDb().select().from(deletedItems);
      expect(logged.map((r) => r.id)).toEqual([id]);
      const [job] = await getDb()
        .select()
        .from(jobs)
        .where(eq(jobs.subjectId, id));
      expect(job.state).toBe("done");
    });

    it("refuses busy and posted items", async () => {
      const id = await createItem({
        uploadId: null,
        name: "one",
        photoIds: [],
      });
      await applyStage(id, "confirm");
      await expect(deleteItem(id)).rejects.toBeInstanceOf(ItemBusyError);
      await applyStage(id, "written_ready");
      await applyStage(id, "post");
      await applyStage(id, "posted");
      await expect(deleteItem(id)).rejects.toBeInstanceOf(StageError);
    });
  });

  describe("confirmItems", () => {
    it("moves grouped items with photos to writing and queues write_item", async () => {
      const a = await addPhoto();
      const ready = await createItem({
        uploadId: null,
        name: "ok",
        photoIds: [a],
      });
      const empty = await createItem({
        uploadId: null,
        name: "empty",
        photoIds: [],
      });
      const written = await writtenItem(1);

      expect(await confirmItems([ready, empty, written, "nope"])).toBe(1);

      const row = await item(ready);
      expect(row.stage).toBe("writing");
      expect((await item(empty)).stage).toBe("grouped");
      expect((await item(written)).stage).toBe("ready");
      const queued = await getDb().select().from(jobs);
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({
        kind: "write_item",
        subjectId: ready,
        subjectRevision: row.revision,
        state: "queued",
      });
    });

    it("rolls back the stage move when enqueue fails, leaving the item grouped", async () => {
      const a = await addPhoto();
      const id = await createItem({
        uploadId: null,
        name: "one",
        photoIds: [a],
      });
      vi.mocked(enqueue).mockImplementationOnce(() => {
        throw new Error("boom");
      });

      await expect(confirmItems([id])).rejects.toThrow("boom");

      expect((await item(id)).stage).toBe("grouped");
      expect(await getDb().select().from(jobs)).toHaveLength(0);
    });
  });
});
