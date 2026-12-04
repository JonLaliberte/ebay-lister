import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { eq } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { getDb } from "@/lib/server/db";
import { items, jobs, photos, uploads } from "@/lib/server/schema";
import { putOriginal, readOriginal } from "@/lib/server/photo-store";
import { addUploadPhoto, createUpload } from "@/lib/server/uploads";
import { runHousekeeping, startHousekeeping } from "@/lib/server/housekeeping";

describe("startHousekeeping", () => {
  const saved = process.env.LISTER_WORKER;
  beforeEach(() => {
    vi.useFakeTimers();
    delete process.env.LISTER_WORKER;
  });
  afterEach(() => {
    vi.useRealTimers();
    if (saved === undefined) delete process.env.LISTER_WORKER;
    else process.env.LISTER_WORKER = saved;
  });

  it("runs at once and then every hour until stopped", async () => {
    const run = vi.fn(async () => {});
    const stop = startHousekeeping({ run });
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("runs only one timer when started twice", async () => {
    const run = vi.fn(async () => {});
    const stop = startHousekeeping({ run });
    const again = startHousekeeping({ run });
    expect(again).toBe(stop);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
    // Stopped: a fresh start works again.
    const restarted = startHousekeeping({ run });
    expect(restarted).not.toBe(stop);
    expect(run).toHaveBeenCalledTimes(3);
    restarted();
  });

  it("does nothing when LISTER_WORKER=off", async () => {
    process.env.LISTER_WORKER = "off";
    const run = vi.fn(async () => {});
    const stop = startHousekeeping({ run });
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    expect(run).not.toHaveBeenCalled();
    stop();
  });

  it("keeps running after a failed pass", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const run = vi.fn(async () => {
      throw new Error("db down");
    });
    const stop = startHousekeeping({ run });
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(run).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalled();
    stop();
    error.mockRestore();
  });
});

describe.skipIf(!hasTestDb)("runHousekeeping", () => {
  useTestDatabase();
  beforeAll(() => {
    process.env.DATA_DIR = fs.mkdtempSync(
      path.join(os.tmpdir(), "lister-housekeeping-"),
    );
  });
  beforeEach(resetTables);
  // runHousekeeping logs a summary line whenever it finds work; keep the
  // test output clean without hiding a real assertion failure.
  let infoSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
  });
  afterEach(() => infoSpy.mockRestore());

  it("completes idle uploads and deletes files of long-removed photos", async () => {
    const now = new Date();
    const upload = await createUpload();
    await addUploadPhoto(
      upload.id,
      "00000000-0000-4000-8000-000000000001",
      new Uint8Array([1]),
      "image/jpeg",
    );
    await getDb()
      .update(uploads)
      .set({ updatedAt: new Date(now.getTime() - 25 * 60 * 60 * 1000) })
      .where(eq(uploads.id, upload.id));

    const oldId = "00000000-0000-4000-8000-000000000002";
    await putOriginal(oldId, new Uint8Array([2]));
    await getDb()
      .insert(photos)
      .values({
        id: oldId,
        uploadId: "old-upload",
        mediaType: "image/jpeg",
        removedAt: new Date(now.getTime() - 400 * 24 * 60 * 60 * 1000),
        createdAt: now,
        updatedAt: now,
      });

    await runHousekeeping(now);

    const [row] = await getDb()
      .select()
      .from(uploads)
      .where(eq(uploads.id, upload.id));
    expect(row.state).toBe("sorting");
    expect(await readOriginal(oldId)).toBeNull();
  });

  // Controller ruling addition: orphan recovery. A job can be lost when the
  // process crashes between a state change and its enqueue; housekeeping
  // re-enqueues the work for any item/upload sitting in a stage that implies
  // a job should be running for it, but isn't.
  describe("orphan recovery", () => {
    async function makeItem(
      id: string,
      stage: string,
      revision = 3,
    ): Promise<void> {
      const now = new Date();
      await getDb()
        .insert(items)
        .values({
          id,
          uploadId: null,
          sku: `Personal-${id}`,
          name: "orphan",
          stage,
          revision,
          createdAt: now,
          updatedAt: now,
        });
    }

    async function makeJob(
      kind: string,
      subjectId: string,
      state: "queued" | "running" | "done" | "failed",
    ): Promise<void> {
      const now = new Date();
      await getDb()
        .insert(jobs)
        .values({
          id: crypto.randomUUID(),
          kind,
          subjectId,
          subjectRevision: 0,
          state,
          runAfter: now,
          claimedUntil:
            state === "running" ? new Date(now.getTime() + 60_000) : null,
          createdAt: now,
          updatedAt: now,
        });
    }

    it("re-enqueues write_item for a writing item with no queued/running write or prepare job", async () => {
      await makeItem("item-writing-orphan", "writing", 5);
      await runHousekeeping();
      const queued = await getDb()
        .select()
        .from(jobs)
        .where(eq(jobs.subjectId, "item-writing-orphan"));
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({
        kind: "write_item",
        state: "queued",
        subjectRevision: 5,
      });
    });

    it("leaves a writing item alone when a write_item job is already queued", async () => {
      await makeItem("item-writing-busy", "writing");
      await makeJob("write_item", "item-writing-busy", "queued");
      await runHousekeeping();
      const jobsFor = await getDb()
        .select()
        .from(jobs)
        .where(eq(jobs.subjectId, "item-writing-busy"));
      expect(jobsFor).toHaveLength(1);
    });

    it("leaves a writing item alone when a prepare_item job is running", async () => {
      await makeItem("item-writing-prep", "writing");
      await makeJob("prepare_item", "item-writing-prep", "running");
      await runHousekeeping();
      const jobsFor = await getDb()
        .select()
        .from(jobs)
        .where(eq(jobs.subjectId, "item-writing-prep"));
      expect(jobsFor).toHaveLength(1);
      expect(jobsFor[0].kind).toBe("prepare_item");
    });

    it("leaves a writing item alone when its only job is a queued prepare_item", async () => {
      await makeItem("item-writing-prep-queued", "writing");
      await makeJob("prepare_item", "item-writing-prep-queued", "queued");
      await runHousekeeping();
      const jobsFor = await getDb()
        .select()
        .from(jobs)
        .where(eq(jobs.subjectId, "item-writing-prep-queued"));
      expect(jobsFor).toHaveLength(1);
      expect(jobsFor[0]).toMatchObject({
        kind: "prepare_item",
        state: "queued",
      });
    });

    it("re-enqueues when the subject's only jobs are done or failed", async () => {
      await makeItem("item-writing-done", "writing", 4);
      await makeJob("write_item", "item-writing-done", "done");
      await makeJob("prepare_item", "item-writing-done", "failed");

      await runHousekeeping();

      const jobsFor = await getDb()
        .select()
        .from(jobs)
        .where(eq(jobs.subjectId, "item-writing-done"));
      expect(jobsFor).toHaveLength(3); // the done + failed rows, plus the new one
      const fresh = jobsFor.filter((j) => j.state === "queued");
      expect(fresh).toHaveLength(1);
      expect(fresh[0]).toMatchObject({
        kind: "write_item",
        subjectRevision: 4,
      });
    });

    it("re-enqueues post_item for a posting item with no queued/running post job", async () => {
      await makeItem("item-posting-orphan", "posting", 7);
      await runHousekeeping();
      const queued = await getDb()
        .select()
        .from(jobs)
        .where(eq(jobs.subjectId, "item-posting-orphan"));
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({
        kind: "post_item",
        state: "queued",
        subjectRevision: 7,
      });
    });

    it("leaves a posting item alone when a post_item job is already running", async () => {
      await makeItem("item-posting-busy", "posting");
      await makeJob("post_item", "item-posting-busy", "running");
      await runHousekeeping();
      const jobsFor = await getDb()
        .select()
        .from(jobs)
        .where(eq(jobs.subjectId, "item-posting-busy"));
      expect(jobsFor).toHaveLength(1);
    });

    it("re-enqueues sort_upload for a sorting upload with no queued/running sort job", async () => {
      const now = new Date();
      await getDb().insert(uploads).values({
        id: "upload-sorting-orphan",
        state: "sorting",
        photoCount: 2,
        createdAt: now,
        updatedAt: now,
      });
      await runHousekeeping();
      const queued = await getDb()
        .select()
        .from(jobs)
        .where(eq(jobs.subjectId, "upload-sorting-orphan"));
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({ kind: "sort_upload", state: "queued" });
    });

    it("leaves a sorting upload alone when a sort_upload job is already queued", async () => {
      const now = new Date();
      await getDb().insert(uploads).values({
        id: "upload-sorting-busy",
        state: "sorting",
        photoCount: 2,
        createdAt: now,
        updatedAt: now,
      });
      await makeJob("sort_upload", "upload-sorting-busy", "queued");
      await runHousekeeping();
      const jobsFor = await getDb()
        .select()
        .from(jobs)
        .where(eq(jobs.subjectId, "upload-sorting-busy"));
      expect(jobsFor).toHaveLength(1);
    });
  });
});
