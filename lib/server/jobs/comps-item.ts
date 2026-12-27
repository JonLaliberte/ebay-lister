import type { CompsSummary, ListingResult } from "@/lib/types";
import { fromJson, toJson } from "@/lib/server/json";
import { getItemRow, saveCompsResult } from "@/lib/server/items";
import { reviewModel } from "@/lib/server/settings";
import { getProviders } from "@/lib/server/providers";
import { PauseQueueError, RetryLaterError, StaleJobError, type Job } from "@/lib/server/queue";
import { errorMessage, translateMissingItem } from "./shared";

// Advisory market price check. It never blocks `ready`, and it never bumps the
// revision, so the result cannot make the owner's open edit look "changed
// elsewhere".
//
// Unlike the other item jobs it does not check the revision: a price check
// depends only on the listing text, and the page auto-saves shipping defaults
// (a revision bump) the moment an item turns ready — exactly when this job is
// queued. Instead it runs only while the item still wants a check
// (compsStatus "loading"), and the result is saved only if the listing is
// still the one it priced (see saveCompsResult). A listing edit marks comps
// "stale" and a regroup clears them, so an outdated result is dropped.
export async function handle(job: Job): Promise<void> {
  await translateMissingItem(async () => {
    const item = await getItemRow(job.subjectId);
    if (!item) throw new StaleJobError(`Item ${job.subjectId} no longer exists.`);
    if (item.compsStatus !== "loading")
      throw new StaleJobError(`Item ${item.sku} no longer wants a price check (${item.compsStatus}).`);
    const listing = fromJson<ListingResult | null>(item.listing, null);
    if (!item.listing || !listing) throw new StaleJobError(`Item ${item.sku} has no listing to price-check.`);
    let comps: CompsSummary | null = null;
    try {
      comps = await getProviders().comps(listing, item.ebayListingId ?? undefined);
    } catch (e) {
      // Rate limits wait and retry; anything else just means "no price data".
      if (e instanceof RetryLaterError || e instanceof PauseQueueError) throw e;
      console.warn(`[comps_item] ${item.sku}: ${errorMessage(e)}`);
    }
    await saveCompsResult(
      item.id,
      item.listing,
      comps?.ok ? { comps: toJson(comps), compsStatus: "ready" } : { comps: null, compsStatus: "unavailable" },
      Boolean(await reviewModel()),
    );
  });
}
