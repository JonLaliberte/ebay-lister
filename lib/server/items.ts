import { runningReviews } from "./review-cancellation";
import crypto from "node:crypto";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { getDb, type Db } from "@/lib/server/db";
import { deletedItems, items, jobs, photos } from "@/lib/server/schema";
import { fromJson, toJson } from "@/lib/server/json";
import { allocateSku } from "@/lib/server/settings";
import { enqueue, StaleJobError, type JobKind } from "@/lib/server/queue";
import { withDeadlockRetry } from "@/lib/server/tx";
import {
  isBusy,
  nextStage,
  type ItemStage,
  type StageEvent,
} from "@/lib/item-stage";
import { listingSchema, type ShippingSelection } from "@/lib/validation";
import type { AiUsage } from "@/lib/ai-usage";
import type { ItemGroup, ListingReview, ListingResult, SoldCompsSummary } from "@/lib/types";
import { LOCK_KEY_PATTERN, snapshotLocks, type LockedValues } from "@/lib/listing-locks";
import { dropLabelPackage } from "@/lib/shipping-defaults";

export type ItemRow = typeof items.$inferSelect;
export type PhotoRow = typeof photos.$inferSelect;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// A transaction that locks rows; rerun if InnoDB rolls it back as a
// deadlock victim (two moves touching the same items at once).
function locked<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withDeadlockRetry(() => getDb().transaction(fn));
}

export class ItemConflictError extends Error {} // revision mismatch → 409
export class ItemBusyError extends Error {} // edit while writing/posting → 409
export class ItemNotFoundError extends Error {} // → 404
export class StageError extends Error {} // action not allowed in this stage → 409
export class PhotoNotFoundError extends Error {} // unknown or removed photo → 404

export type ItemChanges = Partial<{
  name: string;
  locationNote: string;
  listing: ListingResult;
  shipping: Partial<ShippingSelection>;
  crossList: ItemGroup["crossList"];
  aiInstructions: string;
  lockedFields: string[];
}>;

const crossListStatus = z
  .object({
    status: z.enum(["listed", "skipped"]),
    url: z.string().url().max(500).optional(),
  })
  .strict();

// Request-body schema for PATCH /api/items/:id `changes`. Shipping fields are
// validated one by one here; the all-three-dimensions rule of shippingSchema
// is enforced when posting (Task 9), because a half-filled form is saved too.
export const itemChangesSchema = z
  .object({
    name: z.string().trim().min(1).max(255).optional(),
    locationNote: z.string().trim().max(255).optional(),
    listing: listingSchema.optional(),
    shipping: z
      .object({
        fulfillmentPolicyId: z.string().min(1).max(100).optional(),
        paymentPolicyId: z.string().min(1).max(100).optional(),
        returnPolicyId: z.string().min(1).max(100).optional(),
        locationKey: z.string().min(1).max(100).optional(),
        weightOz: z.number().finite().positive().max(2400).optional(),
        lengthIn: z.number().finite().positive().max(200).optional(),
        widthIn: z.number().finite().positive().max(200).optional(),
        heightIn: z.number().finite().positive().max(200).optional(),
      })
      .strict()
      .optional(),
    crossList: z
      .object({
        poshmark: crossListStatus.optional(),
        depop: crossListStatus.optional(),
      })
      .strict()
      .optional(),
    aiInstructions: z.string().max(2000).optional(),
    lockedFields: z.array(z.string().regex(LOCK_KEY_PATTERN)).max(100).optional(),
  })
  .strict();

// Fields whose change bumps `revision` (see the revision rule in the plan's
// shared contracts). Comps and stage-only moves never do.
const REVISION_FIELDS = [
  "name",
  "locationNote",
  "listing",
  "preparation",
  "shipping",
  "crossList",
  "aiInstructions",
  "locks",
] as const;

// What a written item loses when its photos change: everything derived from
// the old photo set. usage (money already spent), eBay ids and the
// publication-attempt SKU are kept.
const REGROUP_CLEAR = {
  listingReview: null,
  listing: null,
  preparation: null,
  preparationError: null,
  comps: null,
  compsStatus: null,
  soldComps: null,
  imageUrls: null,
  uploadedPhotoIds: null,
  postWarnings: null,
  error: null,
} satisfies Partial<ItemRow>;

// Posted items stay read-only except for bookkeeping the owner does after
// posting (cross-listing on other sites, where the item is stored).
const POSTED_EDITABLE = new Set<keyof ItemChanges>([
  "crossList",
  "locationNote",
]);

function touchesRevision(fields: Partial<ItemRow>): boolean {
  return REVISION_FIELDS.some((k) => fields[k] !== undefined);
}

// Columns that only this module manages; callers' `fields` never set them.
function writableFields(fields: Partial<ItemRow>): Partial<ItemRow> {
  const rest = { ...fields };
  delete rest.id;
  delete rest.revision;
  delete rest.stage;
  delete rest.createdAt;
  delete rest.updatedAt;
  return rest;
}

async function lockItem(tx: Tx, id: string): Promise<ItemRow> {
  const [row] = await tx
    .select()
    .from(items)
    .where(eq(items.id, id))
    .for("update");
  if (!row) throw new ItemNotFoundError("Item not found.");
  return row;
}

async function readItem(tx: Tx, id: string): Promise<ItemRow> {
  const [row] = await tx.select().from(items).where(eq(items.id, id));
  if (!row) throw new ItemNotFoundError("Item not found.");
  return row;
}

async function lockPhoto(tx: Tx, id: string): Promise<PhotoRow> {
  const [row] = await tx
    .select()
    .from(photos)
    .where(eq(photos.id, id))
    .for("update");
  if (!row || row.removedAt) throw new PhotoNotFoundError("Photo not found.");
  return row;
}

// The item's current photos in order (position 0 = cover).
async function itemPhotoIds(tx: Tx | Db, itemId: string): Promise<string[]> {
  const rows = await tx
    .select({ id: photos.id })
    .from(photos)
    .where(and(eq(photos.itemId, itemId), isNull(photos.removedAt)))
    .orderBy(asc(photos.position), asc(photos.createdAt), asc(photos.id));
  return rows.map((r) => r.id);
}

// Writes positions 0..n-1 in the given order and attaches the photos to itemId.
async function renumber(
  tx: Tx,
  itemId: string,
  ids: string[],
  now: Date,
): Promise<void> {
  for (const [position, id] of ids.entries()) {
    await tx
      .update(photos)
      .set({ itemId, position, updatedAt: now })
      .where(eq(photos.id, id));
  }
}

function insertAt(ids: string[], id: string, position?: number): string[] {
  const at =
    position === undefined
      ? ids.length
      : Math.max(0, Math.min(ids.length, Math.trunc(position)));
  return [...ids.slice(0, at), id, ...ids.slice(at)];
}

export function assertPhotosMutable(row: ItemRow): void {
  const stage = row.stage as ItemStage;
  if (isBusy(stage))
    throw new ItemBusyError("This item is busy — wait for it to finish.");
  if (!nextStage(stage, "photos_changed"))
    throw new StageError(`Photos can't change on a ${stage} item.`);
}

// The item's photo set changed: bump the revision and, for a written item,
// send it back to grouped without its listing (spec §4, "photos changed").
/**
 * For a write that replaces `row`'s listing: the shipping change that removes
 * package values its printed label filled in (see dropLabelPackage), or
 * nothing when there are none.
 */
export function clearLabelPackage(row: ItemRow): Pick<ItemRow, "shipping"> | Record<string, never> {
  const label = fromJson<ListingResult | null>(row.listing, null)?.package;
  const shipping = fromJson<Partial<ShippingSelection>>(row.shipping, {});
  const next = dropLabelPackage(shipping, label);
  return JSON.stringify(next) === JSON.stringify(shipping) ? {} : { shipping: toJson(next) };
}

async function markPhotosChanged(
  tx: Tx,
  row: ItemRow,
  now: Date,
): Promise<void> {
  assertPhotosMutable(row);
  const written = row.stage !== "grouped";
  await tx
    .update(items)
    .set({
      ...(written ? { ...REGROUP_CLEAR, ...clearLabelPackage(row) } : {}),
      stage: "grouped",
      revision: row.revision + 1,
      updatedAt: now,
    })
    .where(eq(items.id, row.id));
}

export async function getItemRow(id: string): Promise<ItemRow | null> {
  const [row] = await getDb().select().from(items).where(eq(items.id, id));
  return row ?? null;
}

export async function getPhotoRow(id: string): Promise<PhotoRow | null> {
  const [row] = await getDb().select().from(photos).where(eq(photos.id, id));
  return row ?? null;
}

/** Ordered, non-removed photo ids of one item. */
export async function getItemPhotoIds(itemId: string): Promise<string[]> {
  return itemPhotoIds(getDb(), itemId);
}

export interface CreateItemOptions {
  // The sorter's read of the inbox and its long sortPhotos call race the
  // owner's own edits: by the time it attaches photos, one may have been
  // moved into another item (or into an item that's since been written).
  // With this set, a photo whose itemId is no longer null when its row is
  // locked is left exactly where it is — not detached, not counted as a
  // "move" that resets its current owner — instead of being pulled away as
  // createItem normally would. A group left with nothing to attach creates
  // no item at all (and returns null) rather than an empty one.
  onlyFromInbox?: boolean;
}

/**
 * New item in `grouped` with the next SKU. Photos are attached in the given
 * order (removed or unknown photo ids are skipped); photos taken from other
 * items renumber and reset those items like any other move. Returns the new
 * item's id, or (only with `onlyFromInbox`) null when no photo could be
 * attached.
 */
export async function createItem(input: {
  uploadId: string | null;
  name: string;
  photoIds: string[];
}): Promise<string>;
export async function createItem(
  input: { uploadId: string | null; name: string; photoIds: string[] },
  opts: CreateItemOptions,
): Promise<string | null>;
export async function createItem(
  input: { uploadId: string | null; name: string; photoIds: string[] },
  opts: CreateItemOptions = {},
): Promise<string | null> {
  const sku = await allocateSku();
  const id = crypto.randomUUID();
  // Keep only the first occurrence of each id — a duplicate would otherwise
  // "move" the same photo again after it was just attached, bumping its
  // source's revision an extra time and leaving a gap in the new item's
  // position sequence.
  const photoIds = [...new Set(input.photoIds)];

  return locked(async (tx) => {
    // Lock every requested photo and every item that currently owns one of
    // them, and confirm each source item can lose its photo, before writing
    // anything. Like movePhoto/deleteItem/updatePhoto, this keeps `now`
    // (below) from being stamped before a lock wait or a deadlock-retried
    // rerun; it also means a photo that can't be attached (its source is
    // busy or posted) is caught before any row — including the new item
    // itself — is written, so a rejected call leaves nothing behind.
    const toAttach: { photoId: string; sourceId: string | null }[] = [];
    const sources = new Map<string, ItemRow>();
    for (const photoId of photoIds) {
      const [photo] = await tx
        .select()
        .from(photos)
        .where(eq(photos.id, photoId))
        .for("update");
      if (!photo || photo.removedAt) continue; // unknown or removed: skip
      // Claimed by another item since the caller decided to attach it: leave
      // it there untouched instead of stealing it back.
      if (opts.onlyFromInbox && photo.itemId !== null) continue;

      if (photo.itemId && !sources.has(photo.itemId)) {
        const source = await lockItem(tx, photo.itemId);
        assertPhotosMutable(source); // throws (and rolls back) if busy/posted
        sources.set(photo.itemId, source);
      }
      toAttach.push({ photoId, sourceId: photo.itemId });
    }

    if (opts.onlyFromInbox && toAttach.length === 0) return null;

    const now = new Date();
    await tx.insert(items).values({
      id,
      uploadId: input.uploadId,
      sku,
      name: input.name.trim().slice(0, 255) || "new-item",
      locationNote: "",
      stage: "grouped",
      revision: 0,
      createdAt: now,
      updatedAt: now,
    });

    // Detach the accepted photos from each source item — one renumber and
    // one "photos changed" reset per source, however many of its photos are
    // leaving — then attach them all to the new item in the order accepted.
    for (const [sourceId, source] of sources) {
      const moving = new Set(
        toAttach.filter((a) => a.sourceId === sourceId).map((a) => a.photoId),
      );
      const remaining = (await itemPhotoIds(tx, sourceId)).filter(
        (pid) => !moving.has(pid),
      );
      await renumber(tx, sourceId, remaining, now);
      await markPhotosChanged(tx, source, now);
    }

    let position = 0;
    for (const { photoId } of toAttach) {
      await tx
        .update(photos)
        .set({ itemId: id, position, updatedAt: now })
        .where(eq(photos.id, photoId));
      position++;
    }
    return id;
  });
}

/**
 * Owner edit. `revision` must be the item's current revision; a repeated
 * `saveId` (a retried request whose reply was lost) returns the stored
 * revision without applying anything again.
 */
export async function updateItem(
  id: string,
  revision: number,
  saveId: string,
  changes: ItemChanges,
): Promise<number> {
  return locked(async (tx) => {
    const row = await lockItem(tx, id);
    if (row.lastSaveId === saveId) return row.revision;
    const stage = row.stage as ItemStage;
    if (isBusy(stage))
      throw new ItemBusyError("This item is busy — wait for it to finish.");
    if (
      stage === "posted" &&
      (Object.keys(changes) as (keyof ItemChanges)[]).some(
        (k) => changes[k] !== undefined && !POSTED_EDITABLE.has(k),
      )
    )
      throw new StageError("A posted item's listing can't be edited here.");
    if (row.revision !== revision)
      throw new ItemConflictError("Changed elsewhere — reload the item.");

    // Nothing to apply: return the current revision without bumping it or
    // recording saveId, so an empty PATCH can't invalidate another client's
    // optimistic-concurrency revision.
    if (Object.keys(changes).length === 0) return row.revision;

    const next = row.revision + 1;
    const set: Partial<ItemRow> = {
      revision: next,
      lastSaveId: saveId,
      updatedAt: new Date(),
    };
    if (changes.listing || changes.aiInstructions !== undefined || changes.lockedFields) {
      const review = fromJson<ListingReview | null>(row.listingReview, null);
      if (review) {
        // An autosave during pricing may contain a half-typed listing.
        // Invalidate the fallback job too, leaving review to the seller.
        set.listingReview = review.status === "waiting" ? null : toJson({ ...review, stale: true });
      }
    }
    if (changes.name !== undefined) set.name = changes.name;
    if (changes.locationNote !== undefined)
      set.locationNote = changes.locationNote;
    if (changes.listing !== undefined) {
      set.listing = toJson(changes.listing);
      // Prices were checked against the old text (spec §5 step 7); the old
      // comps stay visible until "re-check prices" replaces them. Only mark
      // them stale when there's something to go stale — an item with no
      // comps and no check in flight has no compsStatus to lose.
      if (
        row.comps !== null ||
        row.compsStatus === "ready" ||
        row.compsStatus === "loading"
      )
        set.compsStatus = "stale";
    }
    if (changes.shipping !== undefined) set.shipping = toJson(changes.shipping);
    if (changes.crossList !== undefined)
      set.crossList = toJson(changes.crossList);
    if (changes.aiInstructions !== undefined)
      set.aiInstructions = changes.aiInstructions;
    // Locked values follow the listing: re-read them whenever the listing or
    // the set of locks changes.
    if (changes.listing !== undefined || changes.lockedFields !== undefined) {
      const previous = fromJson<LockedValues>(row.locks, {});
      set.locks = toJson(
        snapshotLocks(
          changes.lockedFields ?? Object.keys(previous),
          changes.listing ?? fromJson<ListingResult | null>(row.listing, null),
          previous,
        ),
      );
    }
    await tx.update(items).set(set).where(eq(items.id, id));
    return next;
  });
}

/**
 * Stage move for jobs and actions. `expectedRevision` (a job's
 * subjectRevision) that no longer matches throws StaleJobError; a move the
 * stage table refuses throws StageError. `fields` are saved in the same
 * write; listing/preparation (or any owner field) bump the revision.
 *
 * With `enqueueNext`, the next job is queued in this same transaction: a
 * crash between the stage move and the enqueue would otherwise leave the item
 * stuck in its new stage with nothing to move it further.
 */
export async function applyStage(
  id: string,
  event: StageEvent,
  fields: Partial<ItemRow> = {},
  expectedRevision?: number,
  enqueueNext?: { kind: JobKind; runAfter?: Date },
  checkLocked?: (row: ItemRow) => void,
): Promise<ItemRow> {
  let cancelReview: string | undefined;
  const saved = await locked(async (tx) => {
    cancelReview = undefined;
    const row = await lockItem(tx, id);
    if (expectedRevision !== undefined && row.revision !== expectedRevision)
      throw new StaleJobError(
        `Item ${id} changed since this job was queued (revision ${expectedRevision} → ${row.revision}).`,
      );
    checkLocked?.(row);
    const next = nextStage(row.stage as ItemStage, event);
    if (!next)
      throw new StageError(`Can't ${event} an item that is ${row.stage}.`);
    const clean = writableFields(fields);
    if (event === "written_ready" && clean.listingReview) {
      // The price check normally brings this job forward. If it never saves,
      // run without comparisons after two minutes.
      const jobId = await enqueue("review_item", id, row.revision, new Date(Date.now() + 120_000), tx);
      clean.listingReview = toJson({ status: "waiting", jobId });
    }
    if (next === "posting") {
      const review = fromJson<ListingReview | null>(row.listingReview, null);
      cancelReview = review?.jobId;
      if (review?.status === "waiting" || review?.status === "pending")
        clean.listingReview = review.problems ? toJson({ status: "done", problems: review.problems, stale: review.stale }) : null;
    }
    if (event === "written_ready") appendUsageUnderLock(row, clean);
    await tx
      .update(items)
      .set({
        ...clean,
        stage: next,
        ...(touchesRevision(clean) ? { revision: row.revision + 1 } : {}),
        updatedAt: new Date(),
      })
      .where(eq(items.id, id));
    const result = await readItem(tx, id);
    if (enqueueNext)
      await enqueue(enqueueNext.kind, id, result.revision, enqueueNext.runAfter, tx);
    return result;
  });
  if (cancelReview) runningReviews.get(cancelReview)?.abort();
  return saved;
}

// Merge at commit time so a late review is never overwritten by a write
// or category preparation that began before its usage arrived.
function appendUsageUnderLock(row: ItemRow, fields: Partial<ItemRow>) {
  if (fields.usage)
    fields.usage = toJson([...fromJson<AiUsage[]>(row.usage, []), ...fromJson<AiUsage[]>(fields.usage, [])]);
}

function fieldsUpdate(clean: Partial<ItemRow>, bump: boolean, now: Date) {
  return {
    ...clean,
    ...(bump ? { revision: sql`${items.revision} + 1` } : {}),
    updatedAt: now,
  };
}

/**
 * Saves fields without a stage move. The revision is bumped when
 * `bumpRevision` is true, or when it is omitted and the fields include a
 * revision field (name, locationNote, listing, preparation, shipping,
 * crossList). Comps-only writes therefore never bump. With
 * `expectedRevision`, the write only happens if the revision still matches;
 * otherwise StaleJobError. With `requireStage`, the write only happens if the
 * item's current stage (read fresh, under the lock below) is one of them;
 * otherwise StaleJobError too — a job's premise can go stale by stage as well
 * as by revision (some stage moves don't bump the revision).
 *
 * With `enqueueNext` or `requireStage`, the whole thing — the lock, the
 * staleness checks, the write, and the next job's enqueue — happens in one
 * transaction: a crash in between (or the enqueue failing) would otherwise
 * either leave stale checks racing the write, or leave the saved fields with
 * nothing queued to act on them. Without either, the plain compare-and-swap
 * UPDATE ... WHERE below is enough on its own.
 */
export async function setItemFields(
  id: string,
  fields: Partial<ItemRow>,
  opts: {
    expectedRevision?: number;
    bumpRevision?: boolean;
    requireStage?: readonly ItemStage[];
    enqueueNext?: { kind: JobKind; runAfter?: Date };
  } = {},
): Promise<ItemRow> {
  const clean = writableFields(fields);
  const bump = opts.bumpRevision ?? touchesRevision(clean);

  if (opts.enqueueNext || opts.requireStage) {
    const enqueueNext = opts.enqueueNext;
    return locked(async (tx) => {
      const row = await lockItem(tx, id);
      if (opts.expectedRevision !== undefined && row.revision !== opts.expectedRevision)
        throw new StaleJobError(
          `Item ${id} changed since this job was queued (expected revision ${opts.expectedRevision}).`,
        );
      if (opts.requireStage && !opts.requireStage.includes(row.stage as ItemStage))
        throw new StaleJobError(`Item ${id} is ${row.stage}; this job no longer applies.`);
      // Taken after the lock (and the checks above), so a run that waited
      // behind another transaction's lock still stamps updatedAt at commit
      // time, not when the wait started.
      const now = new Date();
      const update = { ...clean };
      if (enqueueNext?.kind === "prepare_item" || enqueueNext?.kind === "comps_item")
        appendUsageUnderLock(row, update);
      if (clean.listing && clean.listing !== row.listing && row.listingReview && clean.listingReview === undefined) {
        const review = fromJson<ListingReview | null>(row.listingReview, null);
        if (review) update.listingReview = toJson({ ...review, stale: true });
      }
      await tx.update(items).set(fieldsUpdate(update, bump, now)).where(eq(items.id, id));
      const updated = await readItem(tx, id);
      if (enqueueNext) await enqueue(enqueueNext.kind, id, updated.revision, enqueueNext.runAfter, tx);
      return updated;
    });
  }

  const where =
    opts.expectedRevision === undefined
      ? eq(items.id, id)
      : and(eq(items.id, id), eq(items.revision, opts.expectedRevision));
  const [result] = await getDb().update(items).set(fieldsUpdate(clean, bump, new Date())).where(where);
  if (result.affectedRows === 0) {
    if (!(await getItemRow(id))) throw new ItemNotFoundError("Item not found.");
    throw new StaleJobError(
      `Item ${id} changed since this job was queued (expected revision ${opts.expectedRevision}).`,
    );
  }
  const row = await getItemRow(id);
  if (!row) throw new ItemNotFoundError("Item not found.");
  return row;
}

/**
 * Saves a price check (comps_item's result). A price check depends only on
 * the listing text, so it is gated on that rather than on the revision: under
 * the item's lock, it is saved only while the check is still wanted
 * (compsStatus "loading") and the listing is still exactly the one that was
 * priced (`pricedListing`, the stored JSON the job read). A listing edit marks
 * comps "stale" and a regroup clears them, so either one discards the result;
 * shipping, name, location and cross-list edits don't. Never bumps the
 * revision, so it can't make an open edit look "changed elsewhere".
 * Otherwise StaleJobError; ItemNotFoundError if the item is gone.
 */
export async function saveCompsResult(
  id: string,
  pricedListing: string,
  fields: Pick<Partial<ItemRow>, "comps" | "compsStatus">,
  reviewEnabled: boolean,
): Promise<void> {
  await locked(async (tx) => {
    const row = await lockItem(tx, id);
    if (row.compsStatus !== "loading")
      throw new StaleJobError(`Item ${row.sku} no longer wants this price check (${row.compsStatus}).`);
    if (row.listing !== pricedListing)
      throw new StaleJobError(`Item ${row.sku}'s listing changed during the price check.`);
    // Only the first price check after writing consumes the waiting marker.
    const review = fromJson<ListingReview | null>(row.listingReview, null);
    const listingReview = review?.status === "waiting"
      ? reviewEnabled ? await pendingReview(tx, row) : null
      : row.listingReview;
    await tx
      .update(items)
      .set({ ...fields, listingReview, updatedAt: new Date() })
      .where(eq(items.id, id));
  });
}

async function pendingReview(tx: Tx, row: ItemRow, previous?: ListingReview) {
  const jobId = await enqueue("review_item", row.id, row.revision, undefined, tx);
  return toJson({ ...previous, status: "pending", jobId });
}

export async function requestReview(id: string): Promise<void> {
  await locked(async (tx) => {
    const row = await lockItem(tx, id);
    if (!row.listing || (row.stage !== "ready" && row.stage !== "post_error"))
      throw new StageError("Only a written draft can be reviewed.");
    const previous = fromJson<ListingReview | undefined>(row.listingReview, undefined);
    if (previous?.status === "pending") return;
    const listingReview = await pendingReview(tx, row, previous);
    await tx.update(items).set({ listingReview, updatedAt: new Date() }).where(eq(items.id, id));
  });
}

// Fence the paid call on disk before sending it. A reclaimed job cannot
// spend again even if the worker died before saving the answer.
export async function startReview(id: string, jobId: string): Promise<ItemRow | null> {
  return locked(async (tx) => {
    const row = await lockItem(tx, id);
    const review = fromJson<ListingReview | null>(row.listingReview, null);
    if (review?.jobId !== jobId || !["ready", "post_error"].includes(row.stage)) return null;
    if (review.started) throw new StageError("Review already attempted.");
    await tx.update(items).set({
      listingReview: toJson({ ...review, status: "pending", started: true }),
      updatedAt: new Date(),
    }).where(eq(items.id, id));
    return row;
  });
}

// Never bump the editor revision or replace the listing. A rewrite/regroup
// clears the job id. Edits while the model was reading make its answer stale.
export async function finishReview(
  id: string, jobId: string, result: ListingReview | null, source?: ItemRow, usage: AiUsage[] = [],
): Promise<void> {
  await locked(async (tx) => {
    const row = await lockItem(tx, id);
    const pending = fromJson<ListingReview | null>(row.listingReview, null);
    const previous = fromJson<AiUsage[]>(row.usage, []);
    const addUsage = usage.length && !previous.some((u) => u.reviewJobId === jobId);
    const costs = addUsage
      ? { usage: toJson([...previous, ...usage.map((u) => ({ ...u, reviewJobId: jobId }))]) }
      : {};
    if (pending?.jobId !== jobId) {
      if (addUsage) await tx.update(items).set({ ...costs, updatedAt: new Date() }).where(eq(items.id, id));
      return;
    }
    const stale = source
      ? source.listing !== row.listing || source.locks !== row.locks || source.aiInstructions !== row.aiInstructions
      : pending.stale;
    await tx.update(items).set({
      listingReview: toJson(result && { problems: pending.problems, ...result, stale }),
      ...costs,
      updatedAt: new Date(),
    }).where(eq(items.id, id));
  });
}

/**
 * Saves a sold-price check made for the item at `checkedRevision`. It cost a
 * search from the monthly quota, so it is kept through listing edits (the
 * stored query and date show what was checked); only a new listing from the
 * photos clears it. Refused with StageError when the listing was replaced
 * during the check: every write from the photos (a rewrite, or new photos
 * then confirm) queues a write_item job with a later revision, while edits
 * queue none. Never bumps the revision, like saveCompsResult.
 */
export async function saveSoldComps(
  id: string,
  checkedRevision: number,
  summary: SoldCompsSummary,
): Promise<void> {
  await locked(async (tx) => {
    const row = await lockItem(tx, id);
    const [rewrite] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.subjectId, id), eq(jobs.kind, "write_item"), gt(jobs.subjectRevision, checkedRevision)))
      .limit(1);
    if (rewrite || !row.listing || ["grouped", "writing", "write_error"].includes(row.stage))
      throw new StageError("The listing was replaced during the check, so these sold prices weren't saved.");
    await tx.update(items).set({ soldComps: toJson(summary), updatedAt: new Date() }).where(eq(items.id, id));
  });
}

/**
 * Adds AI calls made for an item outside its jobs (a rewrite) to its usage,
 * under the item's lock so a job saving usage at the same time isn't lost.
 * Never bumps the revision: it isn't an edit.
 */
export async function appendItemUsage(id: string, usage: AiUsage[]): Promise<void> {
  if (!usage.length) return;
  await locked(async (tx) => {
    const row = await lockItem(tx, id);
    const next = [...fromJson<AiUsage[]>(row.usage, []), ...usage];
    await tx.update(items).set({ usage: toJson(next) }).where(eq(items.id, id));
  });
}

/**
 * Claims the post job's per-run attempt marker on `id`, locked and read fresh
 * (never from a snapshot the caller took earlier):
 *
 * - Unset: writes `token` — this run is, so far, the only one that has tried
 *   to publish this item's SKU.
 * - Already this run's `token`: nothing to do.
 * - Anything else (another run's token, or already contested): overwrites it
 *   with the contested sentinel `<sku>#*`, and it stays that way — never back
 *   to a single run's token. More than one run has now tried this SKU, so no
 *   run may later treat a live listing under it as foreign.
 */
export async function claimPublicationAttempt(
  id: string,
  token: string,
): Promise<void> {
  await locked(async (tx) => {
    const row = await lockItem(tx, id);
    const current = row.publicationAttemptSku;
    if (current === token) return;
    const next = current ? contestedAttemptMarker(row.sku) : token;
    if (current === next) return;
    await tx
      .update(items)
      .set({ publicationAttemptSku: next, updatedAt: new Date() })
      .where(eq(items.id, id));
  });
}

// The marker once two or more runs have tried to publish the same SKU.
export function contestedAttemptMarker(sku: string): string {
  return `${sku}#*`;
}

/**
 * Resolves an alreadyListed publish result for `id`. Re-reads
 * publicationAttemptSku fresh under the item's lock — never the snapshot the
 * caller read before publishing — and decides whose attempt the live listing
 * belongs to:
 *
 * - The marker is set to anything other than this run's `token` (another
 *   run's token, or the contested sentinel): some other run of this item's
 *   own posting flow — one that crashed right after its publish went live,
 *   or an overlapping run of the same job — may have created it. Returns
 *   "adopted"; nothing is written here, and the caller records the listing as
 *   this item's own.
 * - The marker is exactly this run's `token`: this run was the only one that
 *   ever tried this SKU (any other claimant would have replaced the token
 *   with the contested sentinel), so the listing is foreign to this item —
 *   most likely a SKU collision with a listing made outside the app. In the
 *   same transaction the marker is cleared and the item is moved to
 *   `post_error`. Returns "foreign"; the caller does nothing further — no
 *   retry, since repeating the same publish would hit the same collision.
 * - The marker is unset: only an earlier "foreign" resolution clears it, and
 *   that already moved the item to `post_error`. This takes the same branch
 *   as "foreign", whose stage move is then refused (`post_error` can't
 *   `post_failed` again) with a StageError, so nothing is overwritten. (Only
 *   if the item were retried back to `posting` in the moment between this
 *   run's claim check and its publish call would it be failed as foreign
 *   again — the claim fence in post-item.ts keeps that window small.)
 */
export async function resolveAlreadyListed(
  id: string,
  token: string,
): Promise<"adopted" | "foreign"> {
  return locked(async (tx) => {
    const row = await lockItem(tx, id);
    if (row.publicationAttemptSku && row.publicationAttemptSku !== token)
      return "adopted";
    const next = nextStage(row.stage as ItemStage, "post_failed");
    if (!next)
      throw new StageError(`Can't post_failed an item that is ${row.stage}.`);
    await tx
      .update(items)
      .set({
        publicationAttemptSku: null,
        stage: next,
        error: `A listing with SKU ${row.sku} is already live on eBay and wasn't posted by this item — check it on eBay.`,
        updatedAt: new Date(),
      })
      .where(eq(items.id, id));
    return "foreign";
  });
}

/**
 * Deletes an item the owner no longer wants. Its photos return to the inbox,
 * its queued jobs are cancelled, and the id is logged in deleted_items so
 * polling clients drop it.
 */
export async function deleteItem(id: string): Promise<void> {
  await locked(async (tx) => {
    const row = await lockItem(tx, id);
    const stage = row.stage as ItemStage;
    if (isBusy(stage))
      throw new ItemBusyError("This item is busy — wait for it to finish.");
    if (stage === "posted")
      throw new StageError("A posted item is kept as the listing record.");
    // Taken after the item is locked, so a run that waited behind another
    // transaction's lock (or was rerun by withDeadlockRetry) still stamps
    // updatedAt/deletedAt at commit time, not when the wait started — a
    // stamp taken earlier could fall outside a poll's overlap window and
    // never be seen.
    const now = new Date();
    await tx
      .update(photos)
      .set({ itemId: null, position: 0, updatedAt: now })
      .where(eq(photos.itemId, id));
    await tx
      .update(jobs)
      .set({ state: "done", lastError: "Item deleted.", updatedAt: now })
      .where(and(eq(jobs.subjectId, id), eq(jobs.state, "queued")));
    await tx.delete(items).where(eq(items.id, id));
    await tx.insert(deletedItems).values({ id, deletedAt: now });
  });
}

/**
 * Moves a photo into an item at `position` (end when omitted), within its
 * item (reorder), or to the inbox (`toItemId` null). Both items are
 * renumbered 0..n-1. Changing an item's photo set bumps its revision and
 * sends a written item back to grouped with its listing, preparation, comps
 * and eBay picture URLs cleared. A reorder bumps the revision and clears only
 * the eBay picture URLs (the listing text doesn't depend on photo order).
 */
export async function movePhoto(
  photoId: string,
  toItemId: string | null,
  position?: number,
): Promise<void> {
  await locked(async (tx) => {
    const photo = await lockPhoto(tx, photoId);
    const fromItemId = photo.itemId;
    if (fromItemId === null && toItemId === null) return;

    // Locking order isn't fixed here (this locks photo → items; deleteItem
    // locks item → photos), so two concurrent transactions can deadlock;
    // withDeadlockRetry reruns whichever one InnoDB picks as the victim.
    const ids = [
      ...new Set([fromItemId, toItemId].filter((x): x is string => !!x)),
    ].sort();
    const lockedItems = new Map<string, ItemRow>();
    for (const id of ids) lockedItems.set(id, await lockItem(tx, id));
    for (const row of lockedItems.values()) assertPhotosMutable(row);

    // Taken after every lock this transaction needs, so a run that waited
    // behind another transaction's lock (or was rerun by withDeadlockRetry)
    // still stamps updatedAt at commit time, not when the wait started.
    const now = new Date();

    if (fromItemId !== null && fromItemId === toItemId) {
      const current = await itemPhotoIds(tx, fromItemId);
      const next = insertAt(
        current.filter((id) => id !== photoId),
        photoId,
        position,
      );
      if (next.every((id, i) => id === current[i])) return;
      await renumber(tx, fromItemId, next, now);
      const row = lockedItems.get(fromItemId)!;
      await tx
        .update(items)
        .set({
          revision: row.revision + 1,
          imageUrls: null,
          uploadedPhotoIds: null,
          updatedAt: now,
        })
        .where(eq(items.id, row.id));
      return;
    }

    if (fromItemId !== null) {
      const remaining = (await itemPhotoIds(tx, fromItemId)).filter(
        (id) => id !== photoId,
      );
      await renumber(tx, fromItemId, remaining, now);
      await markPhotosChanged(tx, lockedItems.get(fromItemId)!, now);
    }
    if (toItemId !== null) {
      const current = (await itemPhotoIds(tx, toItemId)).filter(
        (id) => id !== photoId,
      );
      await renumber(tx, toItemId, insertAt(current, photoId, position), now);
      await markPhotosChanged(tx, lockedItems.get(toItemId)!, now);
    } else {
      await tx
        .update(photos)
        .set({ itemId: null, position: 0, updatedAt: now })
        .where(eq(photos.id, photoId));
    }
  });
}

/**
 * Adds inbox photos to the end of an item, in the given order, with one
 * "photos changed" reset for the lot. A photo that has left the inbox (the
 * owner moved it) or was removed is skipped. Returns how many were added;
 * with none, the item is left untouched.
 */
export async function appendInboxPhotos(
  itemId: string,
  photoIds: string[],
): Promise<number> {
  return locked(async (tx) => {
    const row = await lockItem(tx, itemId);
    assertPhotosMutable(row);
    const adding: string[] = [];
    for (const photoId of new Set(photoIds)) {
      const [photo] = await tx
        .select()
        .from(photos)
        .where(eq(photos.id, photoId))
        .for("update");
      if (photo && !photo.removedAt && photo.itemId === null)
        adding.push(photoId);
    }
    if (!adding.length) return 0;
    // Taken after every lock this transaction needs (see movePhoto).
    const now = new Date();
    const current = await itemPhotoIds(tx, itemId);
    await renumber(tx, itemId, [...current, ...adding], now);
    await markPhotosChanged(tx, row, now);
    return adding.length;
  });
}

/**
 * Photo flags. `analysisSelected` picks which photos the listing writer sees.
 * `removed: true` hides the photo at once (files are deleted by the retention
 * sweep) and detaches it from its item like a move to the inbox. Removing an
 * already-removed photo is a no-op.
 */
export async function updatePhoto(
  photoId: string,
  changes: { analysisSelected?: boolean; removed?: boolean },
): Promise<void> {
  await locked(async (tx) => {
    const [photo] = await tx
      .select()
      .from(photos)
      .where(eq(photos.id, photoId))
      .for("update");
    if (!photo) throw new PhotoNotFoundError("Photo not found.");
    if (photo.removedAt) {
      if (changes.removed) return;
      throw new PhotoNotFoundError("Photo not found.");
    }
    const row = photo.itemId ? await lockItem(tx, photo.itemId) : null;
    if (row && isBusy(row.stage as ItemStage))
      throw new ItemBusyError("This item is busy — wait for it to finish.");

    // Taken after the photo (and its item, if any) are locked, so a run
    // that waited behind another transaction's lock (or was rerun by
    // withDeadlockRetry) still stamps updatedAt at commit time.
    const now = new Date();

    if (changes.removed) return removeLockedPhoto(tx, photo, row, now);

    if (
      changes.analysisSelected !== undefined &&
      changes.analysisSelected !== photo.analysisSelected
    ) {
      await tx
        .update(photos)
        .set({ analysisSelected: changes.analysisSelected, updatedAt: now })
        .where(eq(photos.id, photoId));
    }
  });
}

// Shared by the photo editor and open uploads after locking the photo and
// its owner. Retention handles the original and variants.
export async function removeLockedPhoto(
  tx: Tx,
  photo: PhotoRow,
  owner: ItemRow | null,
  now: Date,
): Promise<void> {
  if (owner) assertPhotosMutable(owner);
  await tx
    .update(photos)
    .set({ removedAt: now, itemId: null, position: 0, updatedAt: now })
    .where(eq(photos.id, photo.id));
  if (owner) {
    await renumber(tx, owner.id, await itemPhotoIds(tx, owner.id), now);
    await markPhotosChanged(tx, owner, now);
  }
}

/**
 * Gate 1: moves each grouped item that has photos to `writing` and queues
 * `write_item` with the item's revision. Other items are skipped. Returns how
 * many were confirmed.
 */
export async function confirmItems(ids: string[]): Promise<number> {
  let confirmed = 0;
  for (const id of new Set(ids)) {
    const revision = await locked(async (tx) => {
      const [row] = await tx
        .select()
        .from(items)
        .where(eq(items.id, id))
        .for("update");
      if (!row || row.stage !== "grouped") return null;
      if ((await itemPhotoIds(tx, id)).length === 0) return null;
      await tx
        .update(items)
        .set({ stage: "writing", error: null, updatedAt: new Date() })
        .where(eq(items.id, id));
      // Queued in the same transaction as the stage move: if this throws,
      // the whole transaction rolls back and the item stays grouped instead
      // of being stuck in `writing` with no job to move it along.
      await enqueue("write_item", id, row.revision, undefined, tx);
      return row.revision;
    });
    if (revision === null) continue;
    confirmed++;
  }
  return confirmed;
}
