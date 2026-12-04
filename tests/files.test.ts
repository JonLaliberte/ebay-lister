import { beforeEach, expect, it } from "vitest";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { dataDir } from "@/lib/server/data-dir";
import { readFileOrNull, writeFileAtomic } from "@/lib/server/files";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "lister-files-"));
});

it("writes, replaces and leaves no temp files behind", async () => {
  const file = path.join(dir, "a.bin");
  await writeFileAtomic(file, "first");
  await writeFileAtomic(file, new Uint8Array([1, 2, 3]));
  expect([...(await readFileOrNull(file))!]).toEqual([1, 2, 3]);
  expect(readdirSync(dir)).toEqual(["a.bin"]);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});

it("readFileOrNull returns null only for a missing file", async () => {
  expect(await readFileOrNull(path.join(dir, "nope"))).toBeNull();
  await expect(readFileOrNull(dir)).rejects.toThrow(); // a directory is an error, not "missing"
});

it("dataDir resolves under DATA_DIR and creates the directory", () => {
  process.env.DATA_DIR = dir;
  const photos = dataDir("photos", "p1");
  expect(photos).toBe(path.join(dir, "photos", "p1"));
  expect(statSync(photos).isDirectory()).toBe(true);
});
