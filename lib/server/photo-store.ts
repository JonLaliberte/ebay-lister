import { promises as fs } from "node:fs";
import path from "node:path";
import { dataDir } from "./data-dir";
import { readFileOrNull, writeFileAtomic } from "./files";

// Photo files, one directory per photo under DATA_DIR/photos/<id>/:
//   original      the bytes as uploaded (JPEG, HEIC, PNG, …)
//   preview.jpg   400 px  — grid thumbnails and sorting
//   analysis.jpg  1024 px — listing writer and category preparation
//   upload.jpg    2400 px — sent to eBay
// Each copy is its own file, written atomically, so making one never touches
// another. The database row (photos table) says whether the photo is removed.

export type Variant = "preview" | "analysis" | "upload";

export class InvalidPhotoIdError extends Error {
  constructor(id: string) {
    super(`Invalid photo id: ${JSON.stringify(id).slice(0, 140)}`);
    this.name = "InvalidPhotoIdError";
  }
}

// Ids become directory names, so allow only characters the app generates
// (UUIDs and similar) and never a leading dot — no "..", no slashes.
const ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

function checkId(id: string): void {
  if (typeof id !== "string" || !ID.test(id)) throw new InvalidPhotoIdError(String(id));
}

// Path of the photo's directory; created only when about to write.
function photoDir(id: string, create: boolean): string {
  checkId(id);
  return create ? dataDir("photos", id) : path.join(dataDir("photos"), id);
}

function variantFile(id: string, v: Variant, create = false): string {
  return path.join(photoDir(id, create), `${v}.jpg`);
}

export async function putOriginal(id: string, bytes: Uint8Array): Promise<void> {
  await writeFileAtomic(path.join(photoDir(id, true), "original"), bytes);
}

export async function readOriginal(id: string): Promise<Buffer | null> {
  return readFileOrNull(path.join(photoDir(id, false), "original"));
}

export async function putVariant(id: string, v: Variant, jpeg: Buffer): Promise<void> {
  await writeFileAtomic(variantFile(id, v, true), jpeg);
}

export async function readVariant(id: string, v: Variant): Promise<Buffer | null> {
  return readFileOrNull(variantFile(id, v));
}

export async function hasVariant(id: string, v: Variant): Promise<boolean> {
  try {
    await fs.access(variantFile(id, v));
    return true;
  } catch {
    return false;
  }
}

export async function deletePhotoFiles(id: string): Promise<void> {
  await fs.rm(photoDir(id, false), { recursive: true, force: true });
}
