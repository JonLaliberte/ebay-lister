import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { getDb } from "@/lib/server/db";
import { photos } from "@/lib/server/schema";
import { deletePhotoFiles, putOriginal, putVariant } from "@/lib/server/photo-store";
import { retentionDays, sweepRemovedPhotos } from "@/lib/server/retention";

afterEach(() => vi.unstubAllEnvs());

describe("retentionDays", () => {
  it("defaults to 365 when the setting is missing or invalid", () => {
    for (const v of [undefined, "", "  ", "0", "-5", "abc", "1.5", "30d"]) {
      if (v === undefined) vi.stubEnv("PHOTO_RETENTION_DAYS", undefined);
      else vi.stubEnv("PHOTO_RETENTION_DAYS", v);
      expect(retentionDays()).toBe(365);
    }
  });

  it("uses a positive whole number of days", () => {
    vi.stubEnv("PHOTO_RETENTION_DAYS", "30");
    expect(retentionDays()).toBe(30);
  });
});

describe.skipIf(!hasTestDb)("sweepRemovedPhotos (database)", () => {
  useTestDatabase();
  const DAY = 24 * 60 * 60 * 1000;
  const now = new Date("2026-09-26T12:00:00.000Z");

  beforeEach(async () => {
    await resetTables();
    process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "lister-retention-"));
  });

  async function addPhoto(id: string, removedAt: Date | null) {
    await getDb().insert(photos).values({
      id,
      uploadId: "u1",
      mediaType: "image/jpeg",
      removedAt,
      createdAt: now,
      updatedAt: now,
    });
    await putOriginal(id, new Uint8Array([1, 2, 3]));
    await putVariant(id, "preview", Buffer.from("x"));
  }
  const dir = (id: string) => path.join(process.env.DATA_DIR!, "photos", id);
  const ids = async () =>
    (await getDb().select({ id: photos.id }).from(photos)).map((r) => r.id).sort();

  it("deletes files and rows only for photos removed before the cutoff", async () => {
    await addPhoto("old", new Date(now.getTime() - 400 * DAY));
    await addPhoto("recent", new Date(now.getTime() - 10 * DAY));
    await addPhoto("kept", null);
    expect(await sweepRemovedPhotos(now)).toBe(1);
    expect(existsSync(dir("old"))).toBe(false);
    expect(existsSync(dir("recent"))).toBe(true);
    expect(existsSync(dir("kept"))).toBe(true);
    expect(await ids()).toEqual(["kept", "recent"]);
    expect(await sweepRemovedPhotos(now)).toBe(0);
  });

  it("follows PHOTO_RETENTION_DAYS", async () => {
    vi.stubEnv("PHOTO_RETENTION_DAYS", "7");
    await addPhoto("recent", new Date(now.getTime() - 10 * DAY));
    expect(await sweepRemovedPhotos(now)).toBe(1);
    expect(await ids()).toEqual([]);
  });

  it("removes the row even when the files are already gone", async () => {
    await addPhoto("old", new Date(now.getTime() - 400 * DAY));
    await deletePhotoFiles("old");
    expect(await sweepRemovedPhotos(now)).toBe(1);
    expect(await ids()).toEqual([]);
  });
});
