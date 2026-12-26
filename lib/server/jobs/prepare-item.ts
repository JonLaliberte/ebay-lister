import { reviewModel } from "@/lib/server/settings";
import type { ItemStage } from "@/lib/item-stage";
import type { ListingResult } from "@/lib/types";
import { fromJson, toJson } from "@/lib/server/json";
import { applyStage, getItemRow, setItemFields, StageError, type ItemRow } from "@/lib/server/items";
import { analysisImages } from "@/lib/server/item-photos";
import { getProviders } from "@/lib/server/providers";
import { StaleJobError, type Job } from "@/lib/server/queue";
import { errorMessage, ignoreMovedOn, loadItemForJob, translateMissingItem } from "./shared";

// Resolves category, specifics and condition (with the enrichment pass over the
// same photos the writer saw). Runs after write_item for a `writing` item, or on
// request for a `ready` or `post_error` item. Writing advances to ready;
// otherwise the stage stays unchanged. Failures set preparation_error and
// all results queue a price check.
export async function handle(job: Job): Promise<void> {
  await translateMissingItem(async () => {
    const item = await loadItemForJob(job, ["writing", "ready", "post_error"]);
    const listing = fromJson<ListingResult | null>(item.listing, null);
    // Only write_item queues this for a writing item, right after saving a listing.
    if (!listing) throw new StaleJobError(`Item ${item.sku} has no listing to prepare.`);
    const images = await analysisImages(item.id);
    const result = await getProviders().prepare(listing, images);
    const usage = toJson(result.usage);
    const fields: Partial<ItemRow> = result.ok
      ? {
          listing: toJson(result.listing),
          preparation: toJson(result.preparation),
          preparationError: null,
          usage,
          comps: null,
          compsStatus: "loading",
        }
      : // The listing stays as written; the owner can fix the category and retry.
        { preparationError: result.error, usage, compsStatus: "loading" };
    await save(item.stage as ItemStage, item.id, fields, job.subjectRevision);
  });
}

// Saves the prepare result, moves a writing item on to ready, and queues the
// price check — all under the item's own lock, in one transaction. A crash
// (or the enqueue itself failing) partway through would otherwise either
// leave a ready-worthy item stuck in writing with a listing nobody will ever
// prepare again, or leave a re-prepared ready item with a fresh
// listing/preparation and no price check ever queued for it.
//
// The stage is re-checked at save time, not just the revision the job was
// queued for: a `post` move (ready -> posting, Task 9) doesn't bump the
// revision, so without this check a re-prepare result landing mid-post could
// overwrite a posting item's listing out from under it. Any stage other than
// the one this job assumed is treated the same as a stale revision — the
// job's premise is gone, so its result is dropped, not applied.
async function save(
  expectedStage: ItemStage,
  id: string,
  fields: Partial<ItemRow>,
  expectedRevision: number,
): Promise<void> {
  if (expectedStage === "writing") {
    try {
      fields.listingReview = (await reviewModel()) ? toJson({ status: "waiting" }) : null;
      await applyStage(id, "written_ready", fields, expectedRevision, { kind: "comps_item" });
    } catch (e) {
      // nextStage refuses "written_ready" from anything but writing — that's
      // this job's premise gone stale, not a real StageError to report.
      if (e instanceof StageError) throw new StaleJobError(e.message);
      throw e;
    }
    return;
  }
  if (expectedStage !== "ready" && expectedStage !== "post_error")
    throw new StaleJobError(`Item ${id} is no longer waiting for preparation.`);
  await setItemFields(id, fields, {
    expectedRevision,
    requireStage: [expectedStage],
    enqueueNext: { kind: "comps_item" },
  });
}

// Preparation threw three times (not a PrepareFailure answer). The listing is
// still usable, so the item goes to ready with the error, as a failed answer would.
export async function onFinalFailure(job: Job, error: unknown): Promise<void> {
  await ignoreMovedOn(async () => {
    const row = await getItemRow(job.subjectId);
    if (!row) return; // deleted meanwhile: nothing to update
    await save(
      row.stage as ItemStage,
      job.subjectId,
      { preparationError: errorMessage(error), compsStatus: "loading" },
      job.subjectRevision,
    );
  });
}
