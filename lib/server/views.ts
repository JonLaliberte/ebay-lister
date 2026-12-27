import { createHash } from "node:crypto";
import { and, asc, gt, inArray, isNull } from "drizzle-orm";
import { getDb } from "@/lib/server/db";
import { deletedItems, items, photos, uploads } from "@/lib/server/schema";
import { fromJson } from "@/lib/server/json";
import { reviewModel } from "@/lib/server/settings";
import { countActiveJobs, pausedReason } from "@/lib/server/queue";
import type { ItemRow, PhotoRow } from "@/lib/server/items";
import type { ItemStage } from "@/lib/item-stage";
import type { AiUsage } from "@/lib/ai-usage";
import type {
  CompsSummary,
  ItemGroup,
  ItemStatus,
  ItemView,
  ListingResult,
  PhotoView,
  PostStatus,
  PreparedCategory,
  ServerState,
  SoldCompsSummary,
  UploadView,
} from "@/lib/types";

type UploadRow = typeof uploads.$inferSelect;

// A write commits a little after it stamps updatedAt, so a poll can run in
// between and miss it. Each poll re-reads this much before `since`; clients
// merge rows by id, so the overlap only resends a few rows.
export const POLL_OVERLAP_MS = 2_000;

const COMPS_STATUSES = new Set(["loading", "ready", "unavailable", "stale"]);

function itemStatus(stage: ItemStage): ItemStatus {
  if (stage === "grouped") return "idle";
  if (stage === "writing") return "writing";
  if (stage === "write_error") return "error";
  return "done";
}

function postStatus(stage: ItemStage): PostStatus {
  if (stage === "posting") return "posting";
  if (stage === "post_error") return "error";
  if (stage === "posted") return "posted";
  return "idle";
}

export function liveVersion(row: ItemRow): string {
  return createHash("sha256")
    .update(JSON.stringify([row.stage, row.sku, row.ebayListingId, row.ebayOfferId, row.listing, row.shipping]))
    .digest("hex");
}

export function toItemView(row: ItemRow, photoIds: string[]): ItemView {
  const stage = row.stage as ItemStage;
  return {
    id: row.id,
    sku: row.sku,
    name: row.name,
    photoIds,
    listing: fromJson<ListingResult | undefined>(row.listing, undefined),
    status: itemStatus(stage),
    error: stage === "write_error" ? (row.error ?? undefined) : undefined,
    preparation: fromJson<PreparedCategory | undefined>(
      row.preparation,
      undefined,
    ),
    preparationError: row.preparationError ?? undefined,
    usage: fromJson<AiUsage[] | undefined>(row.usage, undefined),
    listingReview: fromJson<ItemGroup["listingReview"]>(row.listingReview, undefined),
    compsStatus:
      row.compsStatus && COMPS_STATUSES.has(row.compsStatus)
        ? (row.compsStatus as ItemGroup["compsStatus"])
        : undefined,
    shipping: fromJson<ItemGroup["shipping"]>(row.shipping, undefined),
    imageUrls: fromJson<string[] | undefined>(row.imageUrls, undefined),
    uploadedPhotoIds: fromJson<string[] | undefined>(
      row.uploadedPhotoIds,
      undefined,
    ),
    publicationAttemptSku: row.publicationAttemptSku ?? undefined,
    comps: fromJson<CompsSummary | undefined>(row.comps, undefined),
    soldComps: fromJson<SoldCompsSummary | undefined>(row.soldComps, undefined),
    postStatus: postStatus(stage),
    listingId: row.ebayListingId ?? undefined,
    // While posting, `error` holds why the post is waiting (e.g. "Connect
    // eBay to post"); after a failed post it holds the failure.
    postError:
      stage === "post_error" || stage === "posting"
        ? (row.error ?? undefined)
        : undefined,
    postWarnings: fromJson<string[] | undefined>(row.postWarnings, undefined),
    crossList: fromJson<ItemGroup["crossList"]>(row.crossList, undefined),
    aiInstructions: row.aiInstructions ?? "",
    lockedFields: Object.keys(fromJson<Record<string, unknown>>(row.locks, {})),
    stage,
    uploadId: row.uploadId,
    locationNote: row.locationNote,
    revision: row.revision,
    postedAt: row.postedAt?.toISOString(),
    liveVersion: stage === "posted" ? liveVersion(row) : undefined,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toPhotoView(row: PhotoRow): PhotoView {
  return {
    id: row.id,
    uploadId: row.uploadId,
    itemId: row.itemId,
    position: row.position,
    mediaType: row.mediaType,
    analysisSelected: row.analysisSelected,
    previewUrl: `/api/photos/${row.id}/preview`,
    processed: row.processedAt !== null,
    ...(row.error ? { error: row.error } : {}),
  };
}

export function toUploadView(row: UploadRow): UploadView {
  return {
    id: row.id,
    state: row.state as UploadView["state"],
    photoCount: row.photoCount,
    ...(row.itemId ? { itemId: row.itemId } : {}),
    ...(row.error ? { error: row.error } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Everything that changed since `since` (everything when omitted). Pass the
 * returned `now` back as the next `since`.
 */
export async function readState(since?: Date): Promise<ServerState> {
  const now = new Date();
  const db = getDb();
  const from = since ? new Date(since.getTime() - POLL_OVERLAP_MS) : null;

  const itemRows = await db
    .select()
    .from(items)
    .where(from ? gt(items.updatedAt, from) : undefined)
    .orderBy(asc(items.createdAt), asc(items.id));
  const photoRows = await db
    .select()
    .from(photos)
    .where(from ? gt(photos.updatedAt, from) : isNull(photos.removedAt))
    .orderBy(asc(photos.createdAt), asc(photos.id));
  const uploadRows = await db
    .select()
    .from(uploads)
    .where(from ? gt(uploads.updatedAt, from) : undefined)
    .orderBy(asc(uploads.createdAt), asc(uploads.id));
  const deletedRows = from
    ? await db
        .select({ id: deletedItems.id })
        .from(deletedItems)
        .where(gt(deletedItems.deletedAt, from))
    : [];

  // Each changed item's current photo list, in order.
  const itemIds = itemRows.map((r) => r.id);
  const members = itemIds.length
    ? await db
        .select({ id: photos.id, itemId: photos.itemId })
        .from(photos)
        .where(and(inArray(photos.itemId, itemIds), isNull(photos.removedAt)))
        .orderBy(asc(photos.position), asc(photos.createdAt), asc(photos.id))
    : [];
  const photoIdsByItem = new Map<string, string[]>();
  for (const m of members) {
    if (!m.itemId) continue;
    const list = photoIdsByItem.get(m.itemId) ?? [];
    list.push(m.id);
    photoIdsByItem.set(m.itemId, list);
  }

  return {
    now: now.toISOString(),
    items: itemRows.map((r) => toItemView(r, photoIdsByItem.get(r.id) ?? [])),
    photos: photoRows.filter((r) => !r.removedAt).map(toPhotoView),
    removedPhotoIds: photoRows.filter((r) => r.removedAt).map((r) => r.id),
    uploads: uploadRows.map(toUploadView),
    deletedItemIds: deletedRows.map((r) => r.id),
    reviewsEnabled: Boolean(await reviewModel()),
    pausedReason: await pausedReason(),
    activeJobs: await countActiveJobs(),
  };
}
