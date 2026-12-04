import { and, asc, eq, isNull } from "drizzle-orm";
import { getDb } from "@/lib/server/db";
import { photos, uploads } from "@/lib/server/schema";
import { processPhoto, wireImage } from "@/lib/server/photo-processing";
import { getProviders } from "@/lib/server/providers";
import { getSetting } from "@/lib/server/settings";
import {
  appendInboxPhotos,
  createItem,
  ItemBusyError,
  ItemNotFoundError,
  StageError,
} from "@/lib/server/items";
import { isAllowedModel } from "@/lib/models";
import { RetryLaterError, type Job } from "@/lib/server/queue";
import type { SortResult } from "@/lib/sortPipeline";

// Previews per sortPhotos call — the job sorts the inbox in batches of this
// size so a large upload doesn't hand the AI one huge request.
export const SORT_CHUNK = 100;

export function chunk<T>(xs: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

/**
 * Turns one chunk's sort result (indices into `ids`) into photo-id groups.
 * Out-of-range indices are dropped, and a photo already placed (in this or
 * an earlier chunk, tracked in `taken`) is never placed twice.
 */
export function groupsFromSort(
  ids: string[],
  result: SortResult,
  taken: Set<string>,
): { name: string; photoIds: string[] }[] {
  const out: { name: string; photoIds: string[] }[] = [];
  for (const group of result.groups) {
    const photoIds: string[] = [];
    for (const index of group.photoIndices) {
      const id = Number.isInteger(index) ? ids[index] : undefined;
      if (!id || taken.has(id)) continue;
      taken.add(id);
      photoIds.push(id);
    }
    const name =
      String(group.name ?? "")
        .trim()
        .slice(0, 255) || "item";
    if (photoIds.length > 0) out.push({ name, photoIds });
  }
  return out;
}

async function uploadPhotos(uploadId: string) {
  return getDb()
    .select()
    .from(photos)
    .where(and(eq(photos.uploadId, uploadId), isNull(photos.removedAt)))
    .orderBy(asc(photos.createdAt), asc(photos.id));
}

async function finish(
  uploadId: string,
  state: "sorted" | "failed",
  error: string | null,
): Promise<void> {
  await getDb()
    .update(uploads)
    .set({ state, error, updatedAt: new Date() })
    .where(and(eq(uploads.id, uploadId), eq(uploads.state, "sorting")));
}

// While the target item is being written or posted, wait for it.
export const ITEM_BUSY_RETRY_MS = 15_000;

/**
 * An upload made for one item: its readable photos are added to the end of
 * that item instead of being sorted. If the item was deleted or posted
 * meanwhile, they stay in the inbox and the upload says why.
 */
async function addToItem(
  uploadId: string,
  itemId: string,
  photoIds: string[],
): Promise<void> {
  try {
    await appendInboxPhotos(itemId, photoIds);
  } catch (e) {
    if (e instanceof ItemBusyError)
      throw new RetryLaterError(
        "The listing is busy; its photos are added when it finishes.",
        ITEM_BUSY_RETRY_MS,
      );
    if (e instanceof ItemNotFoundError || e instanceof StageError) {
      await finish(
        uploadId,
        "failed",
        "The listing was deleted or posted before its photos could be added; they are in the inbox.",
      );
      return;
    }
    throw e;
  }
  await finish(uploadId, "sorted", null);
}

/**
 * sort_upload: make the photo copies, sort the previews in chunks, create
 * one grouped item per group (or, for an upload made for one item, add the
 * photos to it). Photos that can't be read, and photos the sorter didn't
 * place, stay in the inbox. Safe to run again after a crash: only photos
 * still in the inbox are sorted.
 */
export async function handle(job: Job): Promise<void> {
  const [upload] = await getDb()
    .select()
    .from(uploads)
    .where(eq(uploads.id, job.subjectId));
  if (!upload || upload.state !== "sorting") return;

  for (const photo of await uploadPhotos(upload.id)) {
    if (!photo.processedAt && !photo.error) await processPhoto(photo.id);
  }

  const usable = (await uploadPhotos(upload.id)).filter(
    (p) => p.processedAt && !p.error,
  );
  if (usable.length === 0) {
    await finish(
      upload.id,
      "failed",
      "None of the photos in this upload could be read.",
    );
    return;
  }

  const inbox = usable.filter((p) => p.itemId === null).map((p) => p.id);
  if (upload.itemId) {
    await addToItem(upload.id, upload.itemId, inbox);
    return;
  }

  const saved = await getSetting<string | null>("sort_model", null);
  const model = isAllowedModel(saved) ? saved : undefined;
  const taken = new Set<string>();
  for (const ids of chunk(inbox, SORT_CHUNK)) {
    const images = await Promise.all(ids.map((id) => wireImage(id, "preview")));
    const result = await getProviders().sortPhotos(images, model);
    for (const group of groupsFromSort(ids, result, taken)) {
      // onlyFromInbox: the sort read the inbox before this (possibly long)
      // sortPhotos call; a photo the owner has since moved elsewhere (or
      // whose item has since been written) is left where it is rather than
      // pulled back out. A group left with nothing to attach creates no item.
      await createItem(
        {
          uploadId: upload.id,
          name: group.name,
          photoIds: group.photoIds,
        },
        { onlyFromInbox: true },
      );
    }
  }
  await finish(upload.id, "sorted", null);
}

/** After the last attempt fails, the upload shows the error. */
export async function onFinalFailure(job: Job, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await finish(
    job.subjectId,
    "failed",
    `Sorting failed: ${message}`.slice(0, 1000),
  );
}
