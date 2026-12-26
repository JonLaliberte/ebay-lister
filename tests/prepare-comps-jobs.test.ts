import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import {
  CATEGORY_ID,
  jobsFor,
  makeItemWithPhotos,
  preparedListing,
  sampleComps,
  sampleListing,
  testProviders,
  usage,
} from "./helpers/pipeline";
import { currentUsage } from "@/lib/ai-usage";
import * as itemStore from "@/lib/server/items";
import { getDb } from "@/lib/server/db";
import { items } from "@/lib/server/schema";
import { confirmItems, deleteItem, getItemRow, updateItem } from "@/lib/server/items";
import { drainQueue } from "@/lib/server/worker";
import { setProvidersForTest } from "@/lib/server/providers";
import { enqueue, RetryLaterError } from "@/lib/server/queue";
import { registerAllHandlers } from "@/lib/server/jobs";
import { fromJson } from "@/lib/server/json";
import type { CompsSummary, ListingResult, PreparedCategory } from "@/lib/types";

// Wraps the real enqueue so most tests are unaffected; individual tests can
// override it with mockImplementationOnce to simulate the enqueue itself
// failing (as tests/items.test.ts does for confirmItems).
vi.mock("@/lib/server/queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/queue")>();
  return { ...actual, enqueue: vi.fn(actual.enqueue) };
});

describe.skipIf(!hasTestDb)("prepare_item and comps_item jobs", () => {
  useTestDatabase();

  beforeAll(() => registerAllHandlers());
  beforeEach(async () => {
    process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "lister-prepare-"));
    process.env.SESSION_SECRET ||= "s".repeat(64);
    await resetTables();
  });
  afterEach(() => setProvidersForTest(null));

  it("takes a confirmed item all the way to ready with a price check", async () => {
    const prepareCalls: { listing: ListingResult; imageCount: number }[] = [];
    const base = testProviders();
    setProvidersForTest(
      testProviders({
        prepare: async (listing, images) => {
          prepareCalls.push({ listing, imageCount: images.length });
          return base.prepare(listing, images);
        },
      }),
    );
    const { itemId } = await makeItemWithPhotos(2);
    const start = (await getItemRow(itemId))!.revision;
    await confirmItems([itemId]);

    expect(await drainQueue()).toBe(4);

    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("ready");
    expect(fromJson<ListingResult | null>(row.listing, null)).toEqual(preparedListing());
    expect(fromJson<PreparedCategory | null>(row.preparation, null)?.categoryId).toBe(CATEGORY_ID);
    expect(row.preparationError).toBeNull();
    expect(row.compsStatus).toBe("ready");
    expect(fromJson<CompsSummary | null>(row.comps, null)?.median).toBe(42);
    expect(fromJson(row.usage, [])).toEqual([usage("analyze"), usage("prepare"), expect.objectContaining(usage("review"))]);
    // Written once and prepared once; the price check does not count.
    expect(row.revision).toBe(start + 2);
    expect(prepareCalls).toEqual([{ listing: sampleListing(), imageCount: 2 }]);
    const [comps] = await jobsFor(itemId, "comps_item");
    expect(comps.subjectRevision).toBe(row.revision);
  });

  it("reviews once without comps after two minutes of price-check backoff", async () => {
    const review = vi.fn(testProviders().review);
    setProvidersForTest(testProviders({
      review, comps: async () => { throw new RetryLaterError("Later", 600_000); },
    }));
    const { itemId } = await makeItemWithPhotos(1);
    await confirmItems([itemId]);
    await drainQueue();
    expect(review).not.toHaveBeenCalled();
    await drainQueue({ now: () => new Date(Date.now() + 121_000) });
    expect(review).toHaveBeenCalledTimes(1);
    expect(review.mock.calls[0][0].comps).toBeUndefined();
  });

  it("reuses the paid response after a transient save failure", async () => {
    const review = vi.fn(testProviders().review);
    setProvidersForTest(testProviders({ review }));
    const { itemId } = await makeItemWithPhotos(1);
    await confirmItems([itemId]);
    const save = vi.spyOn(itemStore, "finishReview").mockRejectedValueOnce(new Error("DB unavailable"));
    try {
      await drainQueue();
      await drainQueue({ now: () => new Date(Date.now() + 60_000) });
      expect(review).toHaveBeenCalledTimes(1);
      expect(save).toHaveBeenCalledTimes(2);
      expect(fromJson((await getItemRow(itemId))!.listingReview, null)).toMatchObject({ status: "done" });
    } finally {
      save.mockRestore();
    }
  });

  it("keeps usage on the item when review parsing fails", async () => {
    setProvidersForTest(testProviders({ review: async () => {
      currentUsage().push(usage("review"));
      throw new Error("Malformed output");
    } }));
    const { itemId } = await makeItemWithPhotos(1);
    await confirmItems([itemId]);
    await drainQueue();
    const row = (await getItemRow(itemId))!;
    expect(fromJson(row.listingReview, null)).toMatchObject({ status: "failed" });
    expect(fromJson(row.usage, [])).toContainEqual(expect.objectContaining(usage("review")));
  });

  it("marks the item ready with the preparation error when preparation fails", async () => {
    setProvidersForTest(
      testProviders({
        prepare: async () => ({
          ok: false,
          error: "Category specifics or conditions could not be loaded. Connect eBay and retry.",
          usage: [usage("prepare")],
        }),
      }),
    );
    const { itemId } = await makeItemWithPhotos(2);
    await confirmItems([itemId]);

    await drainQueue();

    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("ready");
    expect(row.preparationError).toBe("Category specifics or conditions could not be loaded. Connect eBay and retry.");
    expect(row.preparation).toBeNull();
    expect(fromJson<ListingResult | null>(row.listing, null)).toEqual(sampleListing());
    expect(fromJson(row.usage, [])).toEqual([usage("analyze"), usage("prepare"), expect.objectContaining(usage("review"))]);
    expect(row.compsStatus).toBe("ready");
  });

  it("marks prices unavailable when the check has no answer or fails", async () => {
    setProvidersForTest(testProviders({ comps: async () => null }));
    const first = await makeItemWithPhotos(1);
    await confirmItems([first.itemId]);
    await drainQueue();
    expect((await getItemRow(first.itemId))!.compsStatus).toBe("unavailable");

    setProvidersForTest(
      testProviders({
        comps: async () => {
          throw new Error("Browse API returned malformed JSON");
        },
      }),
    );
    const second = await makeItemWithPhotos(1);
    await confirmItems([second.itemId]);
    await drainQueue();
    const row = (await getItemRow(second.itemId))!;
    expect(row.compsStatus).toBe("unavailable");
    expect(row.comps).toBeNull();
    const [job] = await jobsFor(second.itemId, "comps_item");
    expect(job.state).toBe("done");
    expect(job.attempts).toBe(0);
  });

  it("lands the price check without bumping the revision, so an edit made before it still saves", async () => {
    setProvidersForTest(testProviders());
    const { itemId } = await makeItemWithPhotos(2);
    await confirmItems([itemId]);
    await drainQueue({ maxJobs: 2 }); // write + prepare; comps still queued
    const beforeComps = (await getItemRow(itemId))!;
    expect(beforeComps.stage).toBe("ready");
    expect(beforeComps.compsStatus).toBe("loading");

    await drainQueue();

    const afterComps = (await getItemRow(itemId))!;
    expect(afterComps.compsStatus).toBe("ready");
    expect(afterComps.revision).toBe(beforeComps.revision);
    // The owner's page still holds the pre-comps revision: no false conflict.
    const next = await updateItem(itemId, beforeComps.revision, "save-1", { name: "gray fleece" });
    expect(next).toBe(beforeComps.revision + 1);
  });

  it("discards a price check for listing text the owner has since edited", async () => {
    let compsCalls = 0;
    setProvidersForTest(
      testProviders({
        comps: async (listing) => {
          compsCalls++;
          return sampleComps(listing.title);
        },
      }),
    );
    const { itemId } = await makeItemWithPhotos(2);
    await confirmItems([itemId]);
    await drainQueue({ maxJobs: 2 });
    const ready = (await getItemRow(itemId))!;

    const edited = { ...preparedListing(), title: "Patagonia Better Sweater Fleece Jacket Mens Medium" };
    await updateItem(itemId, ready.revision, "save-1", { listing: edited });
    expect((await getItemRow(itemId))!.compsStatus).toBe("stale");

    await drainQueue();

    const row = (await getItemRow(itemId))!;
    expect(compsCalls).toBe(0);
    expect(row.listingReview).toBeNull();
    expect(row.compsStatus).toBe("stale");
    expect(row.comps).toBeNull();
    const [job] = await jobsFor(itemId, "comps_item");
    expect(job.state).toBe("done");
  });

  // The page auto-saves shipping defaults the moment an item turns ready —
  // exactly when comps_item is queued. That bumps the revision but has nothing
  // to do with prices, so the check must still land.
  it("lands the price check after a shipping or name edit made while it was queued", async () => {
    setProvidersForTest(testProviders());
    const { itemId } = await makeItemWithPhotos(2);
    await confirmItems([itemId]);
    await drainQueue({ maxJobs: 2 }); // write + prepare; comps still queued
    const ready = (await getItemRow(itemId))!;
    const r1 = await updateItem(itemId, ready.revision, "save-1", {
      shipping: { weightOz: 12, lengthIn: 10, widthIn: 8, heightIn: 2 },
    });
    const r2 = await updateItem(itemId, r1, "save-2", { name: "gray fleece" });

    await drainQueue();

    const row = (await getItemRow(itemId))!;
    expect(row.compsStatus).toBe("ready");
    expect(fromJson<CompsSummary | null>(row.comps, null)?.median).toBe(42);
    expect(row.revision).toBe(r2);
    const [job] = await jobsFor(itemId, "comps_item");
    expect(job.state).toBe("done");
  });

  it("lands the price check after a shipping edit made while it was running", async () => {
    let itemId = "";
    const base = testProviders();
    setProvidersForTest(
      testProviders({
        comps: async (listing) => {
          const row = (await getItemRow(itemId))!;
          await updateItem(itemId, row.revision, "save-mid", { shipping: { weightOz: 20 } });
          return base.comps(listing);
        },
      }),
    );
    ({ itemId } = await makeItemWithPhotos(2));
    await confirmItems([itemId]);
    await drainQueue();

    const row = (await getItemRow(itemId))!;
    expect(row.compsStatus).toBe("ready");
    expect(fromJson<CompsSummary | null>(row.comps, null)?.median).toBe(42);
  });

  it("discards a price check when the listing text is edited while it runs", async () => {
    let itemId = "";
    const base = testProviders();
    setProvidersForTest(
      testProviders({
        comps: async (listing) => {
          const row = (await getItemRow(itemId))!;
          await updateItem(itemId, row.revision, "save-mid", {
            listing: { ...preparedListing(), title: "Edited title for a fresh check" },
          });
          return base.comps(listing);
        },
      }),
    );
    ({ itemId } = await makeItemWithPhotos(2));
    await confirmItems([itemId]);
    await drainQueue();

    const row = (await getItemRow(itemId))!;
    expect(row.compsStatus).toBe("stale");
    expect(row.comps).toBeNull();
    const [job] = await jobsFor(itemId, "comps_item");
    expect(job.state).toBe("done");
    expect(job.attempts).toBe(0);
  });

  it("keeps the old price check visible, marked stale, after a listing edit", async () => {
    setProvidersForTest(testProviders());
    const { itemId } = await makeItemWithPhotos(2);
    await confirmItems([itemId]);
    await drainQueue();
    const ready = (await getItemRow(itemId))!;
    expect(ready.compsStatus).toBe("ready");

    await updateItem(itemId, ready.revision, "save-1", { listing: { ...preparedListing(), suggested_price: 39 } });

    const row = (await getItemRow(itemId))!;
    expect(row.compsStatus).toBe("stale");
    expect(fromJson<CompsSummary | null>(row.comps, null)?.median).toBe(42);
    expect(row.revision).toBe(ready.revision + 1);
  });

  // prepare_item runs while the item is still "writing"; a direct removal of
  // the row (standing in for the item vanishing mid-run — deleteItem itself
  // refuses a busy item) must leave the job done, not failed.
  it("does nothing when the item is deleted while preparing", async () => {
    let itemId = "";
    setProvidersForTest(
      testProviders({
        prepare: async (listing, images) => {
          await getDb().delete(items).where(eq(items.id, itemId));
          return testProviders().prepare(listing, images);
        },
      }),
    );
    ({ itemId } = await makeItemWithPhotos(2));
    await confirmItems([itemId]);
    await drainQueue({ maxJobs: 1 }); // write_item
    await drainQueue({ maxJobs: 1 }); // prepare_item, deletes the item mid-run

    expect(await getItemRow(itemId)).toBeNull();
    const [job] = await jobsFor(itemId, "prepare_item");
    expect(job.state).toBe("done");
    expect(job.attempts).toBe(0);
    expect(await jobsFor(itemId, "comps_item")).toHaveLength(0);
  });

  // write_item -> prepare_item -> comps_item are meant to happen as one
  // chain; if the comps_item enqueue itself fails, the whole prepare result
  // (fields, stage move) must roll back, not land half-applied with nothing
  // left to check its price.
  it("rolls back the prepare result when queuing the price check fails", async () => {
    setProvidersForTest(testProviders());
    const { itemId } = await makeItemWithPhotos(2);
    await confirmItems([itemId]);
    await drainQueue({ maxJobs: 1 }); // write_item: succeeds, enqueues prepare_item
    const beforePrepare = (await getItemRow(itemId))!;
    expect(beforePrepare.stage).toBe("writing");
    expect(beforePrepare.listing).not.toBeNull();

    vi.mocked(enqueue).mockImplementationOnce(() => {
      throw new Error("boom");
    });

    await drainQueue({ maxJobs: 1 }); // prepare_item: its own comps_item enqueue throws

    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("writing");
    expect(row.listing).toBe(beforePrepare.listing);
    expect(row.preparation).toBeNull();
    expect(row.compsStatus).toBe(beforePrepare.compsStatus);
    expect(row.revision).toBe(beforePrepare.revision);
    const [job] = await jobsFor(itemId, "prepare_item");
    expect(job.state).toBe("queued");
    expect(job.attempts).toBe(1);
    expect(await jobsFor(itemId, "comps_item")).toHaveLength(0);
  });

  // A `post` move (ready -> posting, Task 9) doesn't bump the revision, so a
  // re-prepare result that lands mid-post can only be caught by re-checking
  // the stage under the lock, not the revision alone.
  it("discards a re-prepare result for an item that has moved on to posting", async () => {
    setProvidersForTest(testProviders());
    const { itemId } = await makeItemWithPhotos(2);
    await confirmItems([itemId]);
    await drainQueue(); // write_item + prepare_item + comps_item: item is now ready
    const ready = (await getItemRow(itemId))!;
    expect(ready.stage).toBe("ready");
    const compsJobsBefore = await jobsFor(itemId, "comps_item");

    setProvidersForTest(
      testProviders({
        prepare: async (listing, images) => {
          // Simulate post_item moving the item on while this re-prepare is
          // in flight.
          await getDb().update(items).set({ stage: "posting" }).where(eq(items.id, itemId));
          return testProviders().prepare(listing, images);
        },
      }),
    );
    await enqueue("prepare_item", itemId, ready.revision);

    await drainQueue({ maxJobs: 1 });

    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("posting");
    expect(row.listing).toBe(ready.listing);
    expect(row.preparation).toBe(ready.preparation);
    expect(row.revision).toBe(ready.revision);
    const prepareJobs = await jobsFor(itemId, "prepare_item");
    expect(prepareJobs.every((j) => j.state === "done")).toBe(true);
    expect(await jobsFor(itemId, "comps_item")).toEqual(compsJobsBefore);
  });

  // comps_item runs once the item is "ready" (not busy), so the owner really
  // can delete it through the normal API while the check is in flight.
  it("does nothing when the item is deleted while checking prices", async () => {
    let itemId = "";
    setProvidersForTest(
      testProviders({
        comps: async (listing) => {
          await deleteItem(itemId);
          return sampleComps(listing.title);
        },
      }),
    );
    ({ itemId } = await makeItemWithPhotos(2));
    await confirmItems([itemId]);
    await drainQueue({ maxJobs: 2 }); // write_item + prepare_item
    await drainQueue({ maxJobs: 1 }); // comps_item, deletes the item mid-run

    expect(await getItemRow(itemId)).toBeNull();
    const [job] = await jobsFor(itemId, "comps_item");
    expect(job.state).toBe("done");
    expect(job.attempts).toBe(0);
  });
});
