import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { jobsFor, makeItemWithPhotos, sampleListing, testProviders, usage } from "./helpers/pipeline";
import { getDb } from "@/lib/server/db";
import { items, photos } from "@/lib/server/schema";
import { confirmItems, getItemRow, movePhoto, setItemFields, updateItem, updatePhoto } from "@/lib/server/items";
import { rewriteItem } from "@/lib/server/item-actions";
import type { WriterContext } from "@/lib/server/providers";
import { drainQueue } from "@/lib/server/worker";
import { PauseQueueError, pausedReason, resumeQueue } from "@/lib/server/queue";
import { setProvidersForTest } from "@/lib/server/providers";
import { setSetting } from "@/lib/server/settings";
import { registerAllHandlers } from "@/lib/server/jobs";
import { fromJson } from "@/lib/server/json";
import type { WireImage } from "@/lib/images";
import type { ListingResult } from "@/lib/types";

const hoursFromNow = (n: number) => () => new Date(Date.now() + n * 3_600_000);

describe.skipIf(!hasTestDb)("write_item job", () => {
  useTestDatabase();

  beforeAll(() => registerAllHandlers());
  beforeEach(async () => {
    process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "lister-write-"));
    process.env.SESSION_SECRET ||= "s".repeat(64);
    await resetTables();
  });
  afterEach(() => setProvidersForTest(null));

  it("stores writer photo IDs through preparation and later selection changes", async () => {
    setProvidersForTest(testProviders({ analyze: async () => ({
      listing: { ...sampleListing(), evidence: { Brand: [1] } }, usage: [],
    }) }));
    const { itemId, photoIds } = await makeItemWithPhotos(2);
    await confirmItems([itemId]);
    await drainQueue();
    await updatePhoto(photoIds[0], { analysisSelected: false });
    const row = (await getItemRow(itemId))!;
    expect(fromJson<ListingResult>(row.listing, {} as ListingResult).evidencePhotoIds)
      .toEqual({ Brand: [photoIds[0]] });
  });

  it("sends instructions and locked values to the writer and keeps the locked values", async () => {
    setProvidersForTest(testProviders());
    const { itemId, photoIds } = await makeItemWithPhotos(3);
    await confirmItems([itemId]);
    await drainQueue();
    const written = (await getItemRow(itemId))!;
    const listing = fromJson<ListingResult>(written.listing, {} as ListingResult);
    await updateItem(itemId, written.revision, "lock-1", {
      listing: { ...listing, brand: "Patagonia Worn Wear", item_specifics: { ...listing.item_specifics, Brand: "Patagonia Worn Wear" } },
      lockedFields: ["brand", "title"],
      aiInstructions: "Mention the zipper was replaced.",
    });
    const contexts: (WriterContext | undefined)[] = [];
    setProvidersForTest(testProviders({
      analyze: async (_images, _models, context) => {
        contexts.push(context);
        return {
          listing: {
            ...sampleListing(),
            title: "Rewritten title",
            description: "New description.",
            brand: "Patagonia",
            item_specifics: { Brand: "Patagonia", Color: "Gray" },
            package: { weightOz: 18, lengthIn: 12, widthIn: 10, heightIn: 3, quote: "1.1 lb", photoIndices: [1] },
          },
          usage: [],
        };
      },
    }));

    await rewriteItem(itemId);
    await drainQueue();

    expect(contexts).toEqual([{
      instructions: "Mention the zipper was replaced.",
      lockedFacts: `- Brand: Patagonia Worn Wear\n- Title: ${listing.title}`,
    }]);
    const after = (await getItemRow(itemId))!;
    expect(after.stage).toBe("ready");
    const rewritten = fromJson<ListingResult>(after.listing, {} as ListingResult);
    expect(rewritten.title).toBe(listing.title);
    expect(rewritten.brand).toBe("Patagonia Worn Wear");
    expect(rewritten.item_specifics).toMatchObject({ Brand: "Patagonia Worn Wear", Color: "Gray" });
    expect(rewritten.description).toBe("New description.");
    expect(fromJson(after.shipping, {})).toMatchObject({ weightOz: 18, lengthIn: 12, widthIn: 10, heightIn: 3 });

    // The next rewrite finds no label: the label's values go, the owner's stay.
    const labelled = (await getItemRow(itemId))!;
    await updateItem(itemId, labelled.revision, "own-weight", {
      shipping: { ...fromJson(labelled.shipping, {}), weightOz: 22 },
    });
    setProvidersForTest(testProviders());
    await rewriteItem(itemId);
    await drainQueue();
    const relabelled = fromJson<Record<string, unknown>>((await getItemRow(itemId))!.shipping, {});
    expect(relabelled.weightOz).toBe(22);
    expect(relabelled).not.toHaveProperty("lengthIn");
    expect(relabelled).not.toHaveProperty("heightIn");

    // A photo change clears the listing; the locks and their values stay.
    await movePhoto(photoIds[2], null);
    const regrouped = (await getItemRow(itemId))!;
    expect(regrouped.listing).toBeNull();
    expect(Object.keys(fromJson(regrouped.locks, {}))).toEqual(["brand", "title"]);
    expect(regrouped.aiInstructions).toBe("Mention the zipper was replaced.");
  });

  it("writes the listing from the selected analysis photos with the saved models", async () => {
    const calls: { images: WireImage[]; models: { analysisModel?: string; routerModel?: string } }[] = [];
    setProvidersForTest(
      testProviders({
        analyze: async (images, models) => {
          calls.push({ images, models });
          return { listing: sampleListing(), usage: [usage("analyze")] };
        },
      }),
    );
    await setSetting("analysis_model", "gpt-analysis-test");
    await setSetting("sort_model", "gpt-router-test");
    const { itemId, photoIds } = await makeItemWithPhotos(3);
    await getDb().update(photos).set({ analysisSelected: false }).where(eq(photos.id, photoIds[1]));
    await confirmItems([itemId]);
    const before = (await getItemRow(itemId))!;
    expect(before.stage).toBe("writing");

    expect(await drainQueue({ maxJobs: 1 })).toBe(1);

    expect(calls).toHaveLength(1);
    expect(calls[0].images).toHaveLength(2);
    expect(calls[0].images[0].mediaType).toBe("image/jpeg");
    expect(calls[0].models).toEqual({ analysisModel: "gpt-analysis-test", routerModel: "gpt-router-test" });
    const after = (await getItemRow(itemId))!;
    expect(after.stage).toBe("writing");
    expect(fromJson<ListingResult | null>(after.listing, null)).toEqual(sampleListing());
    expect(fromJson(after.usage, [])).toEqual([usage("analyze")]);
    expect(after.compsStatus).toBe("loading");
    expect(after.revision).toBe(before.revision + 1);
    const prepare = await jobsFor(itemId, "prepare_item");
    expect(prepare).toHaveLength(1);
    expect(prepare[0].state).toBe("queued");
    expect(prepare[0].subjectRevision).toBe(after.revision);
  });

  it("pauses the queue without spending an attempt when OpenAI rejects the key", async () => {
    let rejectKey = true;
    setProvidersForTest(
      testProviders({
        analyze: async () => {
          if (rejectKey) throw new PauseQueueError("OpenAI rejected the API key.");
          return { listing: sampleListing(), usage: [] };
        },
      }),
    );
    const { itemId } = await makeItemWithPhotos(2);
    await confirmItems([itemId]);

    await drainQueue({ maxJobs: 1 });

    expect(await pausedReason()).toBe("OpenAI rejected the API key.");
    const [job] = await jobsFor(itemId, "write_item");
    expect(job.state).toBe("queued");
    expect(job.attempts).toBe(0);
    expect((await getItemRow(itemId))!.stage).toBe("writing");

    // "Resume" continues where it stopped.
    rejectKey = false;
    await resumeQueue();
    await drainQueue({ maxJobs: 1 });
    expect(await pausedReason()).toBeNull();
    expect((await getItemRow(itemId))!.listing).not.toBeNull();
  });

  it("moves the item to write_error with the message after three failed attempts", async () => {
    let calls = 0;
    setProvidersForTest(
      testProviders({
        analyze: async () => {
          calls++;
          throw new Error("The listing writer returned invalid JSON.");
        },
      }),
    );
    const { itemId } = await makeItemWithPhotos(2);
    await confirmItems([itemId]);

    for (const n of [1, 2, 3]) await drainQueue({ now: hoursFromNow(n) });

    expect(calls).toBe(3);
    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("write_error");
    expect(row.error).toBe("The listing writer returned invalid JSON.");
    const [job] = await jobsFor(itemId, "write_item");
    expect(job.state).toBe("failed");
    expect(job.attempts).toBe(3);
  });

  it("discards a listing written for an older revision", async () => {
    let itemId = "";
    setProvidersForTest(
      testProviders({
        analyze: async () => {
          // The item changes while the writer is working.
          await setItemFields(itemId, { name: "renamed meanwhile" }, { bumpRevision: true });
          return { listing: sampleListing(), usage: [] };
        },
      }),
    );
    ({ itemId } = await makeItemWithPhotos(2));
    await confirmItems([itemId]);

    await drainQueue({ maxJobs: 1 });

    const row = (await getItemRow(itemId))!;
    expect(row.listing).toBeNull();
    expect(row.name).toBe("renamed meanwhile");
    const [job] = await jobsFor(itemId, "write_item");
    expect(job.state).toBe("done");
    expect(await jobsFor(itemId, "prepare_item")).toHaveLength(0);
  });

  it("skips the writer when the job was queued for an older revision", async () => {
    let calls = 0;
    setProvidersForTest(
      testProviders({
        analyze: async () => {
          calls++;
          return { listing: sampleListing(), usage: [] };
        },
      }),
    );
    const { itemId } = await makeItemWithPhotos(2);
    await confirmItems([itemId]);
    await setItemFields(itemId, { name: "changed before the job ran" }, { bumpRevision: true });

    await drainQueue({ maxJobs: 1 });

    expect(calls).toBe(0);
    const [job] = await jobsFor(itemId, "write_item");
    expect(job.state).toBe("done");
  });

  it("fails at once when no photo is selected for the writer", async () => {
    let calls = 0;
    setProvidersForTest(
      testProviders({
        analyze: async () => {
          calls++;
          return { listing: sampleListing(), usage: [] };
        },
      }),
    );
    const { itemId } = await makeItemWithPhotos(2);
    await confirmItems([itemId]);
    await getDb().update(photos).set({ analysisSelected: false }).where(eq(photos.itemId, itemId));

    await drainQueue({ maxJobs: 1 });

    expect(calls).toBe(0);
    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("write_error");
    expect(row.error).toBe("Select at least one photo for the listing writer.");
    const [job] = await jobsFor(itemId, "write_item");
    expect(job.state).toBe("done");
    expect(job.attempts).toBe(0);
  });

  // The item can vanish out from under a running job: deleteItem refuses a
  // busy ("writing") item through its own API, but a test (standing in for a
  // direct intervention) can still remove the row while write_item is mid-run.
  // The job must treat that as nothing to do, not as a failure.
  it("does nothing when the item is deleted out from under a running job", async () => {
    let itemId = "";
    setProvidersForTest(
      testProviders({
        analyze: async () => {
          await getDb().delete(items).where(eq(items.id, itemId));
          return { listing: sampleListing(), usage: [] };
        },
      }),
    );
    ({ itemId } = await makeItemWithPhotos(2));
    await confirmItems([itemId]);

    await drainQueue({ maxJobs: 1 });

    expect(await getItemRow(itemId)).toBeNull();
    const [job] = await jobsFor(itemId, "write_item");
    expect(job.state).toBe("done");
    expect(job.attempts).toBe(0);
    expect(await jobsFor(itemId, "prepare_item")).toHaveLength(0);
  });
});
