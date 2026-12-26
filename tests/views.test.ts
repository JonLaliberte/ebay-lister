import crypto from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { getDb } from "@/lib/server/db";
import { items, photos, uploads } from "@/lib/server/schema";
import {
  applyStage,
  confirmItems,
  createItem,
  deleteItem,
  getItemRow,
  updatePhoto,
} from "@/lib/server/items";
import { readState, toItemView } from "@/lib/server/views";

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

describe.skipIf(!hasTestDb)("state views", () => {
  useTestDatabase();
  beforeEach(resetTables);

  it("versions live content independently of notes and cross-list progress", async () => {
    const id = await createItem({ uploadId: null, name: "live", photoIds: [] });
    const row = (await getItemRow(id))!;
    const posted = { ...row, stage: "posted", listing: '{"title":"Original"}' };
    const version = toItemView(posted, []).liveVersion;
    expect(version).toBeTruthy();
    expect(toItemView({ ...posted, revision: 2, locationNote: "Shelf B", crossList: "{}" }, []).liveVersion).toBe(version);
    expect(toItemView({ ...posted, listing: '{"title":"New"}' }, []).liveVersion).not.toBe(version);
    expect(toItemView({ ...posted, shipping: "{}" }, []).liveVersion).not.toBe(version);
  });

  it("readState returns only rows changed since the given time", async () => {
    const oldId = await createItem({
      uploadId: null,
      name: "old",
      photoIds: [],
    });
    const since = new Date();
    await getDb()
      .update(items)
      .set({ updatedAt: new Date(since.getTime() - 60_000) })
      .where(eq(items.id, oldId));
    const a = await addPhoto();
    const newId = await createItem({
      uploadId: null,
      name: "new",
      photoIds: [a],
    });
    const now = new Date();
    await getDb().insert(uploads).values({
      id: "upload-1",
      state: "sorted",
      photoCount: 1,
      createdAt: now,
      updatedAt: now,
    });

    const changed = await readState(since);
    expect(changed.items.map((i) => i.id)).toEqual([newId]);
    expect(changed.items[0].photoIds).toEqual([a]);
    expect(changed.photos.map((p) => p.id)).toEqual([a]);
    expect(changed.photos[0].previewUrl).toBe(`/api/photos/${a}/preview`);
    expect(changed.uploads.map((u) => u.id)).toEqual(["upload-1"]);

    const all = await readState();
    expect(all.items.map((i) => i.id).sort()).toEqual([oldId, newId].sort());
    expect(new Date(all.now).getTime()).toBeGreaterThanOrEqual(since.getTime());
  });

  it("reports deleted items, removed photos and job counts", async () => {
    const a = await addPhoto();
    const b = await addPhoto();
    const id = await createItem({
      uploadId: null,
      name: "one",
      photoIds: [a, b],
    });
    const gone = await createItem({
      uploadId: null,
      name: "gone",
      photoIds: [],
    });
    await confirmItems([id]);
    const since = new Date();
    await applyStage(id, "write_failed", { error: "The writer failed." });
    await updatePhoto(a, { removed: true });
    await deleteItem(gone);

    const state = await readState(since);
    expect(state.deletedItemIds).toEqual([gone]);
    expect(state.removedPhotoIds).toEqual([a]);
    expect(state.photos.map((p) => p.id)).not.toContain(a);
    const view = state.items.find((i) => i.id === id)!;
    expect(view.stage).toBe("grouped");
    expect(view.status).toBe("idle");
    expect(view.photoIds).toEqual([b]);
    expect(state.activeJobs).toBe(1); // the write_item confirmItems queued
    expect(state.pausedReason).toBeNull();
  });

  it("toItemView maps stages to the listing components' statuses", async () => {
    const id = await createItem({
      uploadId: "upload-1",
      name: "one",
      photoIds: [],
    });
    const at = async () => {
      const row = await getItemRow(id);
      if (!row) throw new Error("missing");
      return toItemView(row, ["p1"]);
    };
    expect(await at()).toMatchObject({
      stage: "grouped",
      status: "idle",
      postStatus: "idle",
      photoIds: ["p1"],
      uploadId: "upload-1",
    });
    await applyStage(id, "confirm");
    expect(await at()).toMatchObject({ status: "writing", postStatus: "idle" });
    await applyStage(id, "write_failed", { error: "No photos readable." });
    expect(await at()).toMatchObject({
      status: "error",
      error: "No photos readable.",
      postError: undefined,
    });
    await applyStage(id, "retry", { error: null });
    await applyStage(id, "written_ready", {
      listing: JSON.stringify({ title: "Mug", description: "d" }),
    });
    expect(await at()).toMatchObject({
      status: "done",
      postStatus: "idle",
      listing: { title: "Mug", description: "d" },
    });
    await applyStage(id, "post", { error: "Connect eBay to post" });
    expect(await at()).toMatchObject({
      status: "done",
      postStatus: "posting",
      postError: "Connect eBay to post",
    });
    await applyStage(id, "post_failed", { error: "eBay said no." });
    expect(await at()).toMatchObject({
      postStatus: "error",
      postError: "eBay said no.",
      error: undefined,
    });
    await applyStage(id, "post", { error: null });
    await applyStage(id, "posted", {
      ebayListingId: "123",
      postedAt: new Date(),
    });
    expect(await at()).toMatchObject({
      postStatus: "posted",
      listingId: "123",
      postError: undefined,
    });
  });
});
