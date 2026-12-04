import { eq } from "drizzle-orm";
import heicConvert from "heic-convert";
import sharp from "sharp";
import type { WireImage } from "@/lib/images";
import { getDb } from "./db";
import {
  hasVariant,
  putVariant,
  readOriginal,
  readVariant,
  type Variant,
} from "./photo-store";
import { photos } from "./schema";

// Makes the three JPEG copies of an uploaded original. The browser uploads
// originals only; every resize, rotation and HEIC conversion happens here.

// Longest edge in pixels. Smaller originals are never enlarged.
export const VARIANT_SIZES: Record<Variant, number> = {
  preview: 400,
  analysis: 1024,
  upload: 2400,
};
const VARIANTS = Object.keys(VARIANT_SIZES) as Variant[];
const JPEG_QUALITY = 82;

// HEIF files start with an ISO-BMFF "ftyp" box; its major brand names the
// flavor. iPhones write "heic"; the others are HEIF image/sequence variants.
const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "mif1", "msf1"]);

export function isHeic(bytes: Buffer): boolean {
  if (bytes.length < 12) return false;
  if (bytes.toString("latin1", 4, 8) !== "ftyp") return false;
  return HEIC_BRANDS.has(bytes.toString("latin1", 8, 12));
}

async function render(input: Buffer, v: Variant): Promise<Buffer> {
  const size = VARIANT_SIZES[v];
  return sharp(input)
    .rotate() // apply the EXIF orientation, then drop it
    .resize({ width: size, height: size, fit: "inside", withoutEnlargement: true })
    .jpeg({ quality: JPEG_QUALITY })
    .toBuffer();
}

async function renderAll(input: Buffer, variants: Variant[]): Promise<Map<Variant, Buffer>> {
  const out = new Map<Variant, Buffer>();
  for (const v of variants) out.set(v, await render(input, v));
  return out;
}

// Decodes the original and renders the requested copies. sharp's prebuilt
// libvips cannot decode HEVC-compressed HEIC (iPhone photos), so when sharp
// fails on a HEIC file it is converted to JPEG with heic-convert (libheif
// compiled to JavaScript) and rendered from that. Throws if neither works.
export async function makeVariants(
  original: Buffer,
  variants: Variant[] = VARIANTS,
): Promise<Map<Variant, Buffer>> {
  try {
    return await renderAll(original, variants);
  } catch (e) {
    if (!isHeic(original)) throw e;
    const jpeg = Buffer.from(
      await heicConvert({ buffer: original, format: "JPEG", quality: 0.92 }),
    );
    return renderAll(jpeg, variants);
  }
}

function message(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return `This photo could not be read (${text.split("\n")[0].slice(0, 300)}).`;
}

// Makes whichever copies are missing (so a re-run after a crash only does the
// rest) and records the outcome on the photo row: processedAt on success, or
// error with processedAt left null when the file cannot be decoded. File
// system and database failures propagate so the job retries.
export async function processPhoto(photoId: string): Promise<void> {
  const db = getDb();
  const [row] = await db
    .select({ id: photos.id })
    .from(photos)
    .where(eq(photos.id, photoId))
    .limit(1);
  if (!row) throw new Error(`Photo ${photoId} does not exist.`);

  const missing: Variant[] = [];
  for (const v of VARIANTS) if (!(await hasVariant(photoId, v))) missing.push(v);

  if (missing.length) {
    const markError = (e: unknown) =>
      db
        .update(photos)
        .set({ error: message(e), processedAt: null, updatedAt: new Date() })
        .where(eq(photos.id, photoId));
    // Only a missing original or one that can't be decoded marks the photo.
    // Any other filesystem error (permissions, a full or unmounted disk)
    // propagates from here or putVariant, so the job retries instead of
    // writing off a good photo.
    const original = await readOriginal(photoId);
    if (!original) {
      await markError(new Error("the original file is missing"));
      return;
    }
    let rendered: Map<Variant, Buffer>;
    try {
      rendered = await makeVariants(original, missing);
    } catch (e) {
      await markError(e);
      return;
    }
    for (const [v, jpeg] of rendered) await putVariant(photoId, v, jpeg);
  }

  const now = new Date();
  await db
    .update(photos)
    .set({ processedAt: now, error: null, updatedAt: now })
    .where(eq(photos.id, photoId));
}

// A processed copy in the shape the OpenAI and eBay services take.
export async function wireImage(photoId: string, v: Variant): Promise<WireImage> {
  const jpeg = await readVariant(photoId, v);
  if (!jpeg) throw new Error(`Photo ${photoId} has no ${v} copy yet.`);
  return { mediaType: "image/jpeg", data: jpeg.toString("base64") };
}
