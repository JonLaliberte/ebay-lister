import { and, eq, isNotNull, lt } from "drizzle-orm";
import { getDb } from "./db";
import { deletePhotoFiles } from "./photo-store";
import { photos } from "./schema";

// Removed photos disappear from the app at once (photos.removed_at) but keep
// their files for PHOTO_RETENTION_DAYS, in case one was removed by mistake.
// The housekeeping run (Task 7) calls the sweep at startup and hourly.

const DEFAULT_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

// Whole days from PHOTO_RETENTION_DAYS; missing, invalid, zero or negative
// values fall back to 365.
export function retentionDays(): number {
  const raw = process.env.PHOTO_RETENTION_DAYS?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_DAYS;
  const n = Number(raw);
  return n > 0 ? n : DEFAULT_DAYS;
}

// Deletes the files and rows of photos removed before the cutoff. Files go
// first: if the process dies in between, the row stays and the next sweep
// finishes the job. Returns how many photos were deleted.
export async function sweepRemovedPhotos(now: Date = new Date()): Promise<number> {
  const db = getDb();
  const cutoff = new Date(now.getTime() - retentionDays() * DAY_MS);
  const expired = await db
    .select({ id: photos.id })
    .from(photos)
    .where(and(isNotNull(photos.removedAt), lt(photos.removedAt, cutoff)));
  for (const { id } of expired) {
    await deletePhotoFiles(id);
    await db.delete(photos).where(eq(photos.id, id));
  }
  return expired.length;
}
