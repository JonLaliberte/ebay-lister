import { beforeEach, expect, it } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as store from "@/lib/server/photo-store";

beforeEach(() => {
  process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "lister-photos-"));
});

const photoDir = (id: string) => path.join(process.env.DATA_DIR!, "photos", id);

it("round-trips a 12 MB original", async () => {
  const bytes = new Uint8Array(12 * 1024 * 1024).fill(7);
  await store.putOriginal("p1", bytes);
  const got = await store.readOriginal("p1");
  expect(got?.length).toBe(bytes.length);
  expect(existsSync(path.join(photoDir("p1"), "original"))).toBe(true);
});

it("stores each variant as its own file", async () => {
  await store.putVariant("p1", "preview", Buffer.from("small"));
  await store.putVariant("p1", "upload", Buffer.from("big"));
  expect(await store.hasVariant("p1", "preview")).toBe(true);
  expect(await store.hasVariant("p1", "analysis")).toBe(false);
  expect((await store.readVariant("p1", "upload"))?.toString()).toBe("big");
  expect(await store.readVariant("p1", "analysis")).toBeNull();
  expect(existsSync(path.join(photoDir("p1"), "preview.jpg"))).toBe(true);
  expect(existsSync(path.join(photoDir("p1"), "upload.jpg"))).toBe(true);
});

it("returns null for a photo that was never stored", async () => {
  expect(await store.readOriginal("nope")).toBeNull();
  expect(await store.hasVariant("nope", "preview")).toBe(false);
});

it("deletePhotoFiles removes the whole directory and tolerates a missing one", async () => {
  await store.putOriginal("p1", new Uint8Array([1, 2, 3]));
  await store.putVariant("p1", "preview", Buffer.from("x"));
  await store.deletePhotoFiles("p1");
  expect(existsSync(photoDir("p1"))).toBe(false);
  await expect(store.deletePhotoFiles("p1")).resolves.toBeUndefined();
});

it("rejects ids that could escape the photos directory", async () => {
  for (const id of ["../x", "..", ".", ".hidden", "a/b", "a\\b", "", "x".repeat(129), "a b"]) {
    await expect(store.putOriginal(id, new Uint8Array([1]))).rejects.toBeInstanceOf(
      store.InvalidPhotoIdError,
    );
    await expect(store.readVariant(id, "preview")).rejects.toBeInstanceOf(
      store.InvalidPhotoIdError,
    );
    await expect(store.deletePhotoFiles(id)).rejects.toBeInstanceOf(store.InvalidPhotoIdError);
  }
  expect(existsSync(path.join(process.env.DATA_DIR!, "x"))).toBe(false);
});

it("accepts UUIDs and the other id shapes the app generates", async () => {
  for (const id of ["0b6f0c8e-2a47-4d7e-9a53-0e8f2b9c1d11", "id-123456-0.987", "A_b-9"]) {
    await store.putOriginal(id, new Uint8Array([1]));
    expect(await store.readOriginal(id)).not.toBeNull();
  }
});
