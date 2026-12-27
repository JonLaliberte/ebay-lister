import { compSearchKey } from "@/lib/price-drop";
import { NextResponse } from "next/server";
import { asc, eq } from "drizzle-orm";
import { errorResponse } from "@/lib/server/http";
import { isBusy, type ItemStage } from "@/lib/item-stage";
import { getDb } from "@/lib/server/db";
import {
  appendItemUsage,
  applyStage,
  clearLabelPackage,
  getItemRow,
  ItemBusyError,
  ItemNotFoundError,
  saveSoldComps,
  setItemFields,
  StageError,
  type ItemRow,
} from "@/lib/server/items";
import { itemPhotoIds } from "@/lib/server/item-photos";
import { fromJson } from "@/lib/server/json";
import { getProviders } from "@/lib/server/providers";
import { getSetting, reviewModel } from "@/lib/server/settings";
import { postIssues } from "@/lib/server/post-checks";
import { StaleJobError } from "@/lib/server/queue";
import { items } from "@/lib/server/schema";
import { toItemView } from "@/lib/server/views";
import { SoldCompsError, soldCompsConfigured } from "@/lib/services/sold-comps";
import { describeLocks, type LockedValues } from "@/lib/listing-locks";
import { rewriteInputs, type RewriteInputs } from "@/lib/rewrite-inputs";
import type { CompsSummary, ListingResult, SoldCompsSummary } from "@/lib/types";

// Owner actions that queue background work for one item. Each checks the
// stage first. That way the route can answer 409 with a clear reason instead of
// queuing a job that the handler would only discard. The actual state change
// and enqueue still happen together, under the item's lock (see items.ts's
// applyStage/setItemFields `enqueueNext`), so a concurrent change between this
// check and the write can only ever be caught as a StaleJobError, never leave
// a job queued for a stage or revision that's already gone.

async function requireItem(id: string): Promise<ItemRow> {
  const row = await getItemRow(id);
  if (!row) throw new ItemNotFoundError("Item not found.");
  return row;
}

function refuseBusy(row: ItemRow): void {
  if (isBusy(row.stage as ItemStage))
    throw new ItemBusyError("This item is busy. Wait for the current step to finish.");
}

// write_error → writing (write again); post_error → posting (post again).
export async function retryItem(id: string): Promise<void> {
  const row = await requireItem(id);
  if (row.stage === "write_error") {
    await applyStage(id, "retry", { error: null }, row.revision, { kind: "write_item" });
    return;
  }
  if (row.stage === "post_error") {
    await applyStage(id, "retry", { error: null }, row.revision, { kind: "post_item" });
    return;
  }
  refuseBusy(row);
  throw new StageError(`Nothing to retry: this item is ${row.stage}.`);
}

// ready/post_error → writing: drop the written listing and run the listing
// writer again on the selected photos (then preparation and the price check,
// as on the first write). Unlocked edits to the listing are lost; the item's
// name, location note and shipping stay, except package values the old
// listing's printed label filled in (the new write reads its own). Clearing the listing bumps the revision, so
// a prepare or price check still queued for the old listing goes stale
// instead of landing on (or advancing) the rewrite.
export async function rewriteItem(id: string): Promise<void> {
  const row = await requireItem(id);
  refuseBusy(row);
  if (row.stage !== "ready" && row.stage !== "post_error")
    throw new StageError(`Only a written item can be rewritten; this one is ${row.stage}.`);
  await applyStage(
    id,
    "rewrite",
    {
      listing: null,
      listingReview: null,
      preparation: null,
      preparationError: null,
      comps: null,
      compsStatus: null,
      error: null,
      ...clearLabelPackage(row),
    },
    row.revision,
    { kind: "write_item" },
  );
}

// Re-run category preparation for a written item, keeping ready/post_error;
// an edit made before the job finishes makes the job's result stale.
export async function prepareItemAgain(id: string): Promise<void> {
  const row = await requireItem(id);
  refuseBusy(row);
  if (row.stage !== "ready" && row.stage !== "post_error")
    throw new StageError(`Only a written item can be prepared again; this one is ${row.stage}.`);
  await setItemFields(id, {}, { expectedRevision: row.revision, requireStage: [row.stage as ItemStage], enqueueNext: { kind: "prepare_item" } });
}

export async function recheckPrices(id: string): Promise<void> {
  const row = await requireItem(id);
  refuseBusy(row);
  if (!row.listing || !["ready", "post_error", "posted"].includes(row.stage))
    throw new StageError("Prices can be checked once the listing is written.");
  // Not a user edit: no revision bump.
  await setItemFields(
    id,
    { compsStatus: "loading" },
    { expectedRevision: row.revision, enqueueNext: { kind: "comps_item" } },
  );
}

// Items with a sold-price check in flight. Each check uses a search from the
// monthly quota, so a second click (or another tab) is refused, not repeated.
const soldChecks = new Set<string>();

// One SoldComps search for a written item, run now (not queued) because the
// owner asked for it and is waiting. The result is saved without a revision
// bump; see saveSoldComps.
export async function checkSoldPrices(id: string): Promise<SoldCompsSummary> {
  if (!soldCompsConfigured())
    throw new SoldCompsError("Sold prices aren't set up (SOLDCOMPS_API_KEY, on a marketplace SoldComps covers).", 503);
  const row = await requireItem(id);
  refuseBusy(row);
  if (!row.listing || !["ready", "post_error", "posted"].includes(row.stage))
    throw new StageError("Sold prices can be checked once the listing is written.");
  if (soldChecks.has(id))
    throw new SoldCompsError("Sold prices are already being checked for this item.", 409);
  soldChecks.add(id);
  try {
    const listing = JSON.parse(row.listing) as ListingResult;
    const summary = await getProviders().soldComps(listing, row.ebayListingId ?? undefined);
    summary.searchKey = compSearchKey(listing);
    await saveSoldComps(id, row.revision, summary);
    return summary;
  } finally {
    soldChecks.delete(id);
  }
}

export interface RewriteProposal {
  title: string;
  description: string;
  references: number;
  // The listing fields this was written from. The page applies the proposal
  // only while its copy still matches, so a newer title, size or condition
  // (from this tab or another) isn't paired with text written for the old one.
  from: RewriteInputs;
}

// A new title and description written with the item's comparable listings as
// references, the seller's instructions and locked values. Nothing is saved here: the page applies the proposal as an
// ordinary edit, so it goes through the same save, revision and undo path as
// typing.
export async function rewriteWithComps(id: string): Promise<RewriteProposal> {
  const row = await requireItem(id);
  refuseBusy(row);
  const listing = fromJson<ListingResult | null>(row.listing, null);
  if (!listing || (row.stage !== "ready" && row.stage !== "post_error"))
    throw new StageError("A listing can be rewritten once it's written.");
  const locks = fromJson<LockedValues>(row.locks, {});
  if ("title" in locks && "description" in locks)
    throw new StageError("The title and description are both locked, so there's nothing to rewrite.");
  // Stored comps were matched to the listing as it was when prices were
  // checked. After an edit (stale) or mid-check, search again for the listing
  // as it is now; the stored price check itself is left alone.
  const comps =
    row.compsStatus === "ready"
      ? fromJson<CompsSummary | null>(row.comps, null)
      : await getProviders().comps(listing);
  if (!comps?.ok || !comps.sources?.length)
    throw new StageError("There are no comparable listings to learn from. Re-check prices first.");
  const model = await getSetting<string | null>("analysis_model", null);
  const r = await getProviders().rewrite(listing, comps, model ?? undefined, {
    instructions: row.aiInstructions?.trim() || undefined,
    lockedFacts: describeLocks(locks) || undefined,
  });
  // Counted in the listing's AI cost like the write and preparation calls.
  await appendItemUsage(id, r.usage);
  return {
    // A locked title or description is kept whatever the model returned.
    title: "title" in locks ? listing.title : r.title,
    description: "description" in locks ? listing.description : r.description,
    references: r.references,
    from: rewriteInputs(listing),
  };
}

export function itemActionErrorResponse(e: unknown, context: string): NextResponse {
  if (e instanceof StaleJobError)
    return NextResponse.json(
      { ok: false, code: "CONFLICT", error: "This item changed elsewhere. Reload it and try again." },
      { status: 409 },
    );
  if (e instanceof SoldCompsError)
    return NextResponse.json({ ok: false, code: "SOLDCOMPS", error: e.message }, { status: e.status });
  return errorResponse(context, e);
}

export type PostRequestResult = { ok: true } | { ok: false; issues: string[] };

// The owner's approval (gate 2). The draft is checked here, so problems show at
// once instead of after a queued job fails. The stored preparation may be older
// than 23 hours; postIssues re-signs it, as the post job does.
export async function requestPost(id: string, bulk = false): Promise<PostRequestResult> {
  const row = await requireItem(id);
  if (row.stage !== "ready" && row.stage !== "post_error") {
    refuseBusy(row);
    throw new StageError(`This item is ${row.stage}; it can't be posted.`);
  }
  const issues = postIssues(toItemView(row, await itemPhotoIds(id)));
  if (issues.length) return { ok: false, issues };
  // Locked, moved and enqueued in one transaction (applyStage's enqueueNext):
  // a crash between the stage move and the enqueue would otherwise leave the
  // item stuck in `posting` with no job to move it further.
  // Reviews don't bump revision. Check again under the posting lock so a
  // must-fix arriving between validation and enqueue can't slip through.
  const checkReviews = bulk && Boolean(await reviewModel());
  await applyStage(id, "post", { error: null }, row.revision, { kind: "post_item" }, (current) => {
    if (!checkReviews) return;
    const review = toItemView(current, []).listingReview;
    if (review?.status === "waiting" || review?.status === "pending")
      throw new StageError("Listing review is still in progress.");
    const problems = review?.problems ?? [];
    const blockers = problems.filter((p) => p.level === "must fix");
    if (blockers.length)
      throw new StageError(blockers.map((p) => `Must fix ${p.field}: ${p.problem}`).join(" "));
  });
  return { ok: true };
}

// "Post all ready": every item in `ready`, or just the given ids. Items that
// can't be posted are reported with their reasons; the rest are queued.
export async function postReadyItems(
  ids?: string[],
): Promise<{ queued: number; skipped: { id: string; issues: string[] }[] }> {
  const targets =
    ids ??
    (
      await getDb()
        .select({ id: items.id })
        .from(items)
        .where(eq(items.stage, "ready"))
        .orderBy(asc(items.createdAt))
    ).map((r) => r.id);
  let queued = 0;
  const skipped: { id: string; issues: string[] }[] = [];
  for (const id of targets) {
    try {
      const result = await requestPost(id, true);
      if (result.ok) queued++;
      else skipped.push({ id, issues: result.issues });
    } catch (e) {
      if (
        e instanceof ItemNotFoundError ||
        e instanceof ItemBusyError ||
        e instanceof StageError ||
        e instanceof StaleJobError
      )
        skipped.push({ id, issues: [e.message] });
      else throw e;
    }
  }
  return { queued, skipped };
}
