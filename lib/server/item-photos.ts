import { and, eq, inArray } from "drizzle-orm";
import type { WireImage } from "@/lib/images";
import { getDb } from "@/lib/server/db";
import { photos } from "@/lib/server/schema";
import { wireImage } from "@/lib/server/photo-processing";
import { getItemPhotoIds } from "@/lib/server/items";
import { fitImageBudget } from "@/lib/server/providers";

// eBay and the listing writer both take at most 24 photos per item.
export const MAX_LISTING_PHOTOS = 24;

// The item's photos in display order (cover first). Removed photos never
// count (items.ts's getItemPhotoIds already excludes them). With
// analysisOnly, only the photos the owner left selected for the listing
// writer, still in that same order.
export async function itemPhotoIds(
  itemId: string,
  opts: { analysisOnly?: boolean } = {},
): Promise<string[]> {
  const ids = await getItemPhotoIds(itemId);
  if (!opts.analysisOnly || ids.length === 0) return ids;
  const selected = await getDb()
    .select({ id: photos.id })
    .from(photos)
    .where(and(inArray(photos.id, ids), eq(photos.analysisSelected, true)));
  const keep = new Set(selected.map((r) => r.id));
  return ids.filter((id) => keep.has(id));
}

// The 1024 px copies the writer and the preparation pass look at.
export async function analysisImages(itemId: string): Promise<WireImage[]> {
  const ids = (await itemPhotoIds(itemId, { analysisOnly: true })).slice(0, MAX_LISTING_PHOTOS);
  const images = await Promise.all(ids.map(async (photoId) => ({
    ...await wireImage(photoId, "analysis"), photoId,
  })));
  return fitImageBudget(images);
}
