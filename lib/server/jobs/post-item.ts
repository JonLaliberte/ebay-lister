import type { ListingResult, PreparedCategory } from "@/lib/types";
import type { ShippingSelection } from "@/lib/validation";
import { fromJson, toJson } from "@/lib/server/json";
import { applyStage, claimPublicationAttempt, resolveAlreadyListed, setItemFields } from "@/lib/server/items";
import { itemPhotoIds } from "@/lib/server/item-photos";
import { wireImage } from "@/lib/server/photo-processing";
import { postIssues, refreshPreparation } from "@/lib/server/post-checks";
import { getProviders } from "@/lib/server/providers";
import { WaitForConnectionError, StaleJobError, stillHoldsClaim, type Job } from "@/lib/server/queue";
import { toItemView } from "@/lib/server/views";
import { errorMessage, ignoreMovedOn, loadItemForJob, type ItemRow } from "./shared";

export const EBAY_NOT_CONNECTED = "Connect eBay to post";
// Photos per uploadPhotos call. There is no request-body cap on the server;
// the chunks only keep one slow call from holding every photo.
export const UPLOAD_CHUNK = 12;
const RECONNECT_WAIT_MS = 5 * 60_000;

// Posts an approved item: uploads its 2400 px copies to eBay (unless the same
// photos are already there), records the upload, then publishes. A repeat
// after a crash is safe: publishListing reports alreadyListed for a live SKU,
// and any other run's attempt at it (tracked in publicationAttemptSku — see
// claimPublicationAttempt/resolveAlreadyListed in items.ts) counts as
// success. An alreadyListed answer when this run was the only one that ever
// tried the SKU is someone else's listing, though — that fails for good
// instead, with no retry.
//
// A run only talks to eBay while it still holds its claim on the job: once
// the claim expired and another run took the job over, this run stops
// (StaleJobError; failJob's own fence leaves the job to the new holder)
// instead of publishing alongside it — or mistaking the new run's live
// listing for a foreign one.
export async function handle(job: Job): Promise<void> {
  const item = await loadItemForJob(job, ["posting"]);
  const photoIds = await itemPhotoIds(item.id);
  const issues = postIssues(toItemView(item, photoIds));
  if (issues.length) {
    // Posting the same draft again can't succeed; the owner has to fix it.
    await applyStage(item.id, "post_failed", { error: issues.join("; ") });
    return;
  }

  const providers = getProviders();
  const token = await providers.ebayAccessToken();
  if (!token) {
    await setItemFields(item.id, { error: EBAY_NOT_CONNECTED });
    throw new WaitForConnectionError("eBay isn't connected", RECONNECT_WAIT_MS);
  }
  // Clear a stale "Connect eBay to post" reason now, before the upload — which
  // can itself fail — rather than only in a write below that happens after
  // it. Otherwise a later upload failure would leave the old (now false)
  // reason showing on the item.
  if (item.error) await setItemFields(item.id, { error: null });

  // This run's own opaque marker. job.claimedUntil is unique to this claim (a
  // reclaim after a crash, or an overlapping run, gets its own), so no two
  // runs of any job ever compute the same token. Claimed before publishing:
  // written if the marker is unset, or replaced by the contested sentinel if
  // another run already claimed it. Either way a crash between here and the
  // item ending up `posted` leaves proof, for whichever run checks next, that
  // some run of THIS item reached this point.
  // Fits comfortably in publication_attempt_sku's varchar(50): SKUs are
  // "Personal-" (9 chars) plus the counter's digits — even an absurd 12-digit
  // item count is 21 chars — and a millisecond epoch is 13 digits today,
  // reaching 14 only in the year 2286; 21 + 1 + 14 = 36, well under 50.
  const myAttemptToken = `${item.sku}#${job.claimedUntil!.getTime()}`;
  await assertClaimHeld(job);
  await claimPublicationAttempt(item.id, myAttemptToken);

  const imageUrls = await ensureUploaded(item, photoIds, token);
  await setItemFields(item.id, {
    imageUrls: toJson(imageUrls),
    uploadedPhotoIds: toJson(photoIds),
    error: null,
  });

  // postIssues passed, so the listing and a matching preparation exist.
  const listing = fromJson<ListingResult | null>(item.listing, null)!;
  const preparation = refreshPreparation(fromJson<PreparedCategory | null>(item.preparation, null)!);
  // The upload can be slow enough to outlast the claim; check again right
  // before the one call that creates a listing.
  await assertClaimHeld(job);
  const result = await providers.publish(token, {
    sku: item.sku,
    inventoryClaimedSku: item.inventoryClaimedSku,
    onInventoryClaimed: async () => {
      await assertClaimHeld(job);
      await setItemFields(item.id, { inventoryClaimedSku: item.sku }, { requireStage: ["posting"] });
    },
    listing,
    imageUrls,
    shipping: fromJson<ShippingSelection | undefined>(item.shipping, undefined),
    review: {
      categoryId: preparation.categoryId,
      expiresAt: preparation.expiresAt,
      signature: preparation.signature,
    },
    expectedPhotoCount: photoIds.length,
  });

  if (!result.success) {
    if (result.skuConflict) {
      await applyStage(item.id, "post_failed", {
        publicationAttemptSku: null,
        error: result.error || "This SKU already exists on eBay. Nothing was overwritten.",
      });
      return;
    }
    if (!result.alreadyListed || !result.listingId) throw new Error(result.error || "eBay rejected the listing.");
    if ((await resolveAlreadyListed(item.id, myAttemptToken)) === "foreign") return;
    // "adopted": another run of this item's own posting flow (this job's own
    // earlier attempt, or an overlapping run) may have created this listing.
    // Fall through and record it below, same as an outright success.
  }

  const warnings = result.warnings ?? [];
  // No revision check: the listing is live on eBay, so it is recorded whatever
  // happened to the row meanwhile.
  await applyStage(item.id, "posted", {
    ebayListingId: result.listingId ?? null,
    ebayOfferId: result.offerId ?? null,
    postWarnings: toJson(warnings.length ? warnings : null),
    postedAt: new Date(),
    error: null,
  });
}

async function assertClaimHeld(job: Job): Promise<void> {
  if (!(await stillHoldsClaim(job)))
    throw new StaleJobError(
      `post_item ${job.subjectId} lost its claim to another run; stopping before calling eBay.`,
    );
}

async function ensureUploaded(item: ItemRow, photoIds: string[], token: string): Promise<string[]> {
  const uploadedIds = fromJson<string[]>(item.uploadedPhotoIds, []);
  const saved = fromJson<string[]>(item.imageUrls, []);
  if (uploadedIds.join(",") === photoIds.join(",") && saved.length === photoIds.length) return saved;
  const urls: string[] = [];
  for (let offset = 0; offset < photoIds.length; offset += UPLOAD_CHUNK) {
    const chunk = photoIds.slice(offset, offset + UPLOAD_CHUNK);
    const images = await Promise.all(chunk.map((id) => wireImage(id, "upload")));
    const batch = await getProviders().uploadPhotos(token, images, item.sku, offset);
    if (batch.length !== chunk.length)
      throw new Error("Some photos failed to upload to eBay. Nothing was published.");
    urls.push(...batch);
  }
  return urls;
}

// Counted attempts or transient posting retries exhausted: show the last
// error on the item and allow the owner to edit or retry.
export async function onFinalFailure(job: Job, error: unknown): Promise<void> {
  await ignoreMovedOn(() => applyStage(job.subjectId, "post_failed", { error: errorMessage(error) }));
}
