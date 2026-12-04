import { beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { eq } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { getDb } from "@/lib/server/db";
import { photos } from "@/lib/server/schema";
import { putOriginal, putVariant, readVariant } from "@/lib/server/photo-store";
import {
  VARIANT_SIZES,
  isHeic,
  makeVariants,
  processPhoto,
  wireImage,
} from "@/lib/server/photo-processing";

// 1600×1200 pixels stored sideways with EXIF orientation 6 (display = rotate
// 90° clockwise): left half red, right half blue. Upright it is 1200×1600
// with red on top.
const ROTATED = readFileSync(path.join(__dirname, "fixtures/rotated-6.jpg"));
// 800×600 HEIC written by macOS `sips` (HEVC — sharp's prebuilt libvips
// cannot decode it, so this exercises the heic-convert fallback).
const HEIC = readFileSync(path.join(__dirname, "fixtures/sample.heic"));

async function pixel(jpeg: Buffer, x: number, y: number): Promise<number[]> {
  const { data } = await sharp(jpeg)
    .extract({ left: x, top: y, width: 1, height: 1 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return [...data];
}

beforeEach(() => {
  process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "lister-processing-"));
});

describe("makeVariants", () => {
  it("applies the EXIF orientation and fits each copy inside its size without enlarging", async () => {
    const out = await makeVariants(ROTATED);
    const dims = async (v: "preview" | "analysis" | "upload") => {
      const m = await sharp(out.get(v)!).metadata();
      return [m.format, m.width, m.height, m.orientation ?? 1];
    };
    expect(await dims("preview")).toEqual(["jpeg", 300, 400, 1]);
    expect(await dims("analysis")).toEqual(["jpeg", 768, 1024, 1]);
    expect(await dims("upload")).toEqual(["jpeg", 1200, 1600, 1]); // not enlarged to 2400
    const [r1, , b1] = await pixel(out.get("preview")!, 150, 10);
    const [r2, , b2] = await pixel(out.get("preview")!, 150, 390);
    expect(r1).toBeGreaterThan(200); // red on top
    expect(b1).toBeLessThan(60);
    expect(b2).toBeGreaterThan(200); // blue at the bottom
    expect(r2).toBeLessThan(60);
  });

  it("renders only the requested copies", async () => {
    const out = await makeVariants(ROTATED, ["preview"]);
    expect([...out.keys()]).toEqual(["preview"]);
  });

  it("converts HEIC through the fallback decoder", async () => {
    const out = await makeVariants(HEIC);
    const m = await sharp(out.get("preview")!).metadata();
    expect([m.format, m.width, m.height]).toEqual(["jpeg", 400, 300]);
    const a = await sharp(out.get("analysis")!).metadata();
    expect([a.width, a.height]).toEqual([800, 600]);
  });

  it("throws on bytes that are not an image", async () => {
    await expect(makeVariants(Buffer.from("definitely not a photo"))).rejects.toThrow();
    await expect(makeVariants(ROTATED.subarray(0, 2000))).rejects.toThrow();
  });
});

describe("isHeic", () => {
  it("recognizes HEIF brands by the ftyp box", () => {
    expect(isHeic(HEIC)).toBe(true);
    for (const brand of ["heic", "heix", "hevc", "hevx", "mif1", "msf1"]) {
      const b = Buffer.alloc(16);
      b.write("ftyp", 4, "latin1");
      b.write(brand, 8, "latin1");
      expect(isHeic(b)).toBe(true);
    }
  });

  it("rejects JPEG, AVIF and short input", () => {
    expect(isHeic(ROTATED)).toBe(false);
    const avif = Buffer.alloc(16);
    avif.write("ftyp", 4, "latin1");
    avif.write("avif", 8, "latin1");
    expect(isHeic(avif)).toBe(false);
    expect(isHeic(Buffer.from("ftyp"))).toBe(false);
  });
});

it("VARIANT_SIZES matches the spec", () => {
  expect(VARIANT_SIZES).toEqual({ preview: 400, analysis: 1024, upload: 2400 });
});

describe.skipIf(!hasTestDb)("processPhoto (database)", () => {
  useTestDatabase();
  beforeEach(() => resetTables());

  async function addPhoto(id: string, bytes: Buffer, mediaType = "image/jpeg") {
    const now = new Date();
    await getDb().insert(photos).values({
      id,
      uploadId: "u1",
      mediaType,
      createdAt: now,
      updatedAt: now,
    });
    await putOriginal(id, bytes);
  }
  async function photoRow(id: string) {
    const [r] = await getDb().select().from(photos).where(eq(photos.id, id));
    return r;
  }

  it("writes all three copies and sets processedAt", async () => {
    await addPhoto("p1", ROTATED);
    await processPhoto("p1");
    for (const v of ["preview", "analysis", "upload"] as const)
      expect(await readVariant("p1", v)).not.toBeNull();
    const r = await photoRow("p1");
    expect(r.processedAt).toBeInstanceOf(Date);
    expect(r.error).toBeNull();
  });

  it("processes a HEIC original", async () => {
    await addPhoto("p1", HEIC, "image/heic");
    await processPhoto("p1");
    expect((await photoRow("p1")).processedAt).toBeInstanceOf(Date);
    const img = await wireImage("p1", "preview");
    expect(img.mediaType).toBe("image/jpeg");
    const m = await sharp(Buffer.from(img.data, "base64")).metadata();
    expect([m.format, m.width]).toEqual(["jpeg", 400]);
  });

  it("marks an unreadable file with an error and leaves processedAt null", async () => {
    await addPhoto("p1", Buffer.from("corrupt bytes, not a photo"));
    await expect(processPhoto("p1")).resolves.toBeUndefined();
    const r = await photoRow("p1");
    expect(r.processedAt).toBeNull();
    expect(r.error).toMatch(/could not be read/);
    expect(await readVariant("p1", "preview")).toBeNull();
  });

  it("marks a photo whose original is missing", async () => {
    const now = new Date();
    await getDb()
      .insert(photos)
      .values({ id: "p1", uploadId: "u1", mediaType: "image/jpeg", createdAt: now, updatedAt: now });
    await processPhoto("p1");
    expect((await photoRow("p1")).error).toMatch(/original file is missing/);
  });

  // A disk problem is not the photo's fault: the error propagates so the
  // sort job retries, instead of marking a good photo unreadable for good.
  it("lets a filesystem error reading the original propagate without marking the photo", async () => {
    const now = new Date();
    await getDb()
      .insert(photos)
      .values({ id: "p1", uploadId: "u1", mediaType: "image/jpeg", createdAt: now, updatedAt: now });
    // A directory where the original file should be: reading it fails with EISDIR.
    mkdirSync(path.join(process.env.DATA_DIR!, "photos", "p1", "original"), { recursive: true });
    await expect(processPhoto("p1")).rejects.toMatchObject({ code: "EISDIR" });
    const r = await photoRow("p1");
    expect(r.error).toBeNull();
    expect(r.processedAt).toBeNull();
  });

  it("skips copies that already exist", async () => {
    await addPhoto("p1", ROTATED);
    await putVariant("p1", "preview", Buffer.from("kept as is"));
    const file = path.join(process.env.DATA_DIR!, "photos", "p1", "preview.jpg");
    const before = statSync(file).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    await processPhoto("p1");
    expect(statSync(file).mtimeMs).toBe(before);
    expect((await readVariant("p1", "preview"))?.toString()).toBe("kept as is");
    expect(await readVariant("p1", "upload")).not.toBeNull();
    // A second run has nothing left to do and changes no file.
    const uploadFile = path.join(process.env.DATA_DIR!, "photos", "p1", "upload.jpg");
    const uploadBefore = statSync(uploadFile).mtimeMs;
    await new Promise((r) => setTimeout(r, 20));
    await processPhoto("p1");
    expect(statSync(uploadFile).mtimeMs).toBe(uploadBefore);
  });

  it("clears an earlier error once processing succeeds", async () => {
    await addPhoto("p1", ROTATED);
    await getDb().update(photos).set({ error: "old failure" }).where(eq(photos.id, "p1"));
    await processPhoto("p1");
    expect((await photoRow("p1")).error).toBeNull();
  });

  it("wireImage fails clearly for an unprocessed photo", async () => {
    await addPhoto("p1", ROTATED);
    await expect(wireImage("p1", "analysis")).rejects.toThrow(/no analysis copy/);
  });
});
