import { fromJson, toJson } from "@/lib/server/json";
import { capturePhotoEvidence } from "@/lib/photo-evidence";
import { applyLocks, describeLocks, type LockedValues } from "@/lib/listing-locks";
import { prefillPackage } from "@/lib/shipping-defaults";
import type { ShippingSelection } from "@/lib/validation";
import { applyStage, setItemFields } from "@/lib/server/items";
import { analysisImages } from "@/lib/server/item-photos";
import { getProviders } from "@/lib/server/providers";
import { type Job } from "@/lib/server/queue";
import { getSetting } from "@/lib/server/settings";
import { errorMessage, ignoreMovedOn, loadItemForJob, translateMissingItem } from "./shared";

// Writes the listing for a confirmed item from its selected 1024 px photos,
// using the models chosen in the picker, then queues preparation. The
// seller's instructions and locked values go to the writer with its prompt;
// locked values are then put back over whatever it returned.
export async function handle(job: Job): Promise<void> {
  await translateMissingItem(async () => {
    const item = await loadItemForJob(job, ["writing"]);
    const images = await analysisImages(item.id);
    if (!images.length) {
      // Retrying can't help until the owner selects photos again.
      await applyStage(
        item.id,
        "write_failed",
        { error: "Select at least one photo for the listing writer." },
        job.subjectRevision,
      );
      return;
    }
    const [analysisModel, sortModel] = await Promise.all([
      getSetting<string | null>("analysis_model", null),
      getSetting<string | null>("sort_model", null),
    ]);
    const locks = fromJson<LockedValues>(item.locks, {});
    // The profile router runs on the sorting model, as it did in the browser.
    const result = await getProviders().analyze(
      images,
      { analysisModel: analysisModel ?? undefined, routerModel: sortModel ?? undefined },
      {
        instructions: item.aiInstructions?.trim() || undefined,
        lockedFacts: describeLocks(locks) || undefined,
      },
    );
    const listing = applyLocks(capturePhotoEvidence(result.listing, images), locks);
    // A weight or size printed on the box fills only empty package fields.
    const shipping = fromJson<Partial<ShippingSelection>>(item.shipping, {});
    const prefilled = prefillPackage(shipping, listing.package);
    // A new listing replaces everything derived from the previous one. Saving
    // it and queuing preparation happen in the same transaction: a crash
    // between the two would otherwise leave the item "writing" with a listing
    // but nothing left to prepare it.
    await setItemFields(
      item.id,
      {
        listing: toJson(listing),
        ...(JSON.stringify(prefilled) !== JSON.stringify(shipping)
          ? { shipping: toJson(prefilled) }
          : {}),
        usage: toJson(result.usage),
        listingReview: null,
        preparation: null,
        preparationError: null,
        comps: null,
        compsStatus: "loading",
        // A new listing from the photos may be a different item; sold
        // prices are kept through edits and re-prepares, but not this.
        soldComps: null,
        error: null,
      },
      {
        expectedRevision: job.subjectRevision,
        bumpRevision: true,
        enqueueNext: { kind: "prepare_item" },
      },
    );
  });
}

// Third counted failure: show the error on the item with a Retry button.
export async function onFinalFailure(job: Job, error: unknown): Promise<void> {
  await ignoreMovedOn(() =>
    applyStage(job.subjectId, "write_failed", { error: errorMessage(error) }, job.subjectRevision),
  );
}
