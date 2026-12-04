import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { and, eq } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import {
  jobsFor,
  makeItemWithPhotos,
  preparedListing,
  sampleComps,
  samplePreparation,
  sampleSoldComps,
  sampleListing,
  testProviders,
  makeReadyItem,
} from "./helpers/pipeline";
import { applyStage, confirmItems, getItemRow, setItemFields, updateItem } from "@/lib/server/items";
import { drainQueue } from "@/lib/server/worker";
import { getDb } from "@/lib/server/db";
import { jobs } from "@/lib/server/schema";
import { setProvidersForTest } from "@/lib/server/providers";
import { registerAllHandlers } from "@/lib/server/jobs";
import { fromJson, toJson } from "@/lib/server/json";
import { POST as retryPOST } from "@/app/api/items/[id]/retry/route";
import { POST as preparePOST } from "@/app/api/items/[id]/prepare/route";
import { POST as recheckPOST } from "@/app/api/items/[id]/recheck-prices/route";
import { POST as rewritePOST } from "@/app/api/items/[id]/rewrite/route";
import { POST as soldPOST } from "@/app/api/items/[id]/sold-comps/route";
import { POST as rewriteWithCompsPOST } from "@/app/api/items/[id]/rewrite-with-comps/route";
import { rewriteInputs, sameRewriteInputs } from "@/lib/rewrite-inputs";
import type { ListingResult, PreparedCategory, SoldCompsSummary } from "@/lib/types";
import { requestPost } from "@/lib/server/item-actions";
import { SoldCompsError } from "@/lib/services/sold-comps";

// Wraps the real getItemRow so most tests are unaffected; the conflict test
// below overrides it once to land a concurrent edit right after an action's
// own read, the same way tests/items.test.ts mocks enqueue to simulate a
// failure mid-transaction.
vi.mock("@/lib/server/items", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/server/items")>();
  return { ...actual, getItemRow: vi.fn(actual.getItemRow) };
});

function post(pathname: string): NextRequest {
  return new NextRequest(`https://lister.test${pathname}`, {
    method: "POST",
    headers: { "x-forwarded-for": crypto.randomUUID() },
  });
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function readyItem(): Promise<string> {
  const { itemId } = await makeItemWithPhotos(2);
  await confirmItems([itemId]);
  await drainQueue();
  return itemId;
}

describe.skipIf(!hasTestDb)("item action routes", () => {
  useTestDatabase();

  beforeAll(() => registerAllHandlers());
  beforeEach(async () => {
    process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "lister-actions-"));
    process.env.SESSION_SECRET ||= "s".repeat(64);
    await resetTables();
    setProvidersForTest(testProviders());
  });
  afterEach(() => setProvidersForTest(null));

  it("prepares a corrected category after a failed post and permits posting again", async () => {
    const { itemId } = await makeReadyItem();
    await applyStage(itemId, "post");
    await applyStage(itemId, "post_failed", { error: "Wrong category" });
    const before = (await getItemRow(itemId))!;
    const listing = { ...preparedListing(), category_id: "12345" };
    await updateItem(itemId, before.revision, crypto.randomUUID(), { listing });
    expect((await requestPost(itemId)).ok).toBe(false);
    setProvidersForTest(testProviders({ prepare: async (input) => ({
      ok: true, listing: input,
      preparation: { ...samplePreparation(), categoryId: "12345" }, usage: [],
    }) }));
    expect((await preparePOST(post(`/api/items/${itemId}/prepare`), params(itemId))).status).toBe(200);
    await drainQueue();
    const after = (await getItemRow(itemId))!;
    expect(after.stage).toBe("post_error");
    expect(fromJson<PreparedCategory>(after.preparation, {} as PreparedCategory).categoryId).toBe("12345");
    expect((await requestPost(itemId)).ok).toBe(true);
  });

  it("does not save preparation over a post that started while preparation ran", async () => {
    const { itemId } = await makeReadyItem();
    await applyStage(itemId, "post");
    await applyStage(itemId, "post_failed", { error: "Try again" });
    const before = (await getItemRow(itemId))!;
    setProvidersForTest(testProviders({ prepare: async (listing) => {
      await applyStage(itemId, "post");
      return { ok: true, listing: { ...listing, title: "Must not land" }, preparation: samplePreparation(), usage: [] };
    } }));
    await preparePOST(post(`/api/items/${itemId}/prepare`), params(itemId));
    await drainQueue({ maxJobs: 1 });
    const after = (await getItemRow(itemId))!;
    expect(after.stage).toBe("posting");
    expect(after.listing).toBe(before.listing);
  });

  it("retries a failed write", async () => {
    const { itemId } = await makeItemWithPhotos(2);
    await applyStage(itemId, "confirm");
    await applyStage(itemId, "write_failed", { error: "The listing writer timed out." });

    const res = await retryPOST(post(`/api/items/${itemId}/retry`), params(itemId));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("writing");
    expect(row.error).toBeNull();
    const [job] = await jobsFor(itemId, "write_item");
    expect(job.state).toBe("queued");
    expect(job.subjectRevision).toBe(row.revision);
    await drainQueue();
    expect((await getItemRow(itemId))!.stage).toBe("ready");
  });

  it("refuses to retry an item that has not failed", async () => {
    const ready = await readyItem();
    const readyRes = await retryPOST(post(`/api/items/${ready}/retry`), params(ready));
    expect(readyRes.status).toBe(409);
    expect((await readyRes.json()).code).toBe("STAGE");

    const { itemId: writing } = await makeItemWithPhotos(1);
    await applyStage(writing, "confirm");
    const busyRes = await retryPOST(post(`/api/items/${writing}/retry`), params(writing));
    expect(busyRes.status).toBe(409);
    expect((await busyRes.json()).code).toBe("BUSY");

    const missing = crypto.randomUUID();
    const missingRes = await retryPOST(post(`/api/items/${missing}/retry`), params(missing));
    expect(missingRes.status).toBe(404);
    expect((await missingRes.json()).code).toBe("NOT_FOUND");
  });

  it("retries a failed post", async () => {
    const itemId = await readyItem();
    await applyStage(itemId, "post");
    await applyStage(itemId, "post_failed", { error: "eBay rejected the offer." });

    const res = await retryPOST(post(`/api/items/${itemId}/retry`), params(itemId));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("posting");
    expect(row.error).toBeNull();
    const [job] = await jobsFor(itemId, "post_item");
    expect(job.state).toBe("queued");
    expect(job.subjectRevision).toBe(row.revision);
  });

  it("re-runs preparation for a ready item", async () => {
    const itemId = await readyItem();
    const before = (await getItemRow(itemId))!;
    setProvidersForTest(
      testProviders({
        prepare: async (listing) => ({
          ok: true,
          listing: { ...listing, category_id: "11484" },
          preparation: { ...samplePreparation(), categoryId: "11484", categoryName: "Sweaters" },
          usage: [],
        }),
      }),
    );

    const res = await preparePOST(post(`/api/items/${itemId}/prepare`), params(itemId));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    await drainQueue();
    const after = (await getItemRow(itemId))!;
    expect(after.stage).toBe("ready");
    expect(fromJson<PreparedCategory | null>(after.preparation, null)?.categoryName).toBe("Sweaters");
    expect(after.revision).toBe(before.revision + 1);
    expect(after.compsStatus).toBe("ready");
  });

  it("refuses to prepare an item that is busy or not written", async () => {
    const { itemId: writing } = await makeItemWithPhotos(1);
    await applyStage(writing, "confirm");
    const busy = await preparePOST(post(`/api/items/${writing}/prepare`), params(writing));
    expect(busy.status).toBe(409);
    expect((await busy.json()).code).toBe("BUSY");

    const { itemId: grouped } = await makeItemWithPhotos(1);
    const notWritten = await preparePOST(post(`/api/items/${grouped}/prepare`), params(grouped));
    expect(notWritten.status).toBe(409);
    expect((await notWritten.json()).code).toBe("STAGE");
    expect(await jobsFor(grouped, "prepare_item")).toHaveLength(0);
  });

  it("rewrites a written listing from its photos", async () => {
    const itemId = await readyItem();
    const before = (await getItemRow(itemId))!;
    await updateItem(itemId, before.revision, crypto.randomUUID(), {
      listing: { ...preparedListing(), title: "Edited by hand" },
      locationNote: "Bin 4",
    });
    setProvidersForTest(testProviders({
      analyze: async () => ({ listing: { ...sampleListing(), title: "Written again" }, usage: [] }),
    }));

    const res = await rewritePOST(post(`/api/items/${itemId}/rewrite`), params(itemId));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const writing = (await getItemRow(itemId))!;
    expect(writing.stage).toBe("writing");
    expect(writing.listing).toBeNull();
    expect(writing.preparation).toBeNull();
    const queued = (await jobsFor(itemId, "write_item")).filter((j) => j.state === "queued");
    expect(queued).toHaveLength(1);
    expect(queued[0].subjectRevision).toBe(writing.revision);
    await drainQueue();
    const after = (await getItemRow(itemId))!;
    expect(after.stage).toBe("ready");
    expect(fromJson<ListingResult | null>(after.listing, null)?.title).toBe("Written again");
    expect(after.preparation).not.toBeNull();
    expect(after.locationNote).toBe("Bin 4");
  });

  it("drops a preparation queued for the listing being rewritten", async () => {
    const itemId = await readyItem();
    await preparePOST(post(`/api/items/${itemId}/prepare`), params(itemId));
    setProvidersForTest(testProviders({
      analyze: async () => ({ listing: { ...sampleListing(), title: "Written again" }, usage: [] }),
    }));
    await rewritePOST(post(`/api/items/${itemId}/rewrite`), params(itemId));
    // Hold the new write back so the old preparation runs first, while the
    // item is already writing.
    await getDb()
      .update(jobs)
      .set({ runAfter: new Date(Date.now() + 60_000) })
      .where(and(eq(jobs.subjectId, itemId), eq(jobs.kind, "write_item"), eq(jobs.state, "queued")));
    await drainQueue();
    expect((await getItemRow(itemId))!.stage).toBe("writing");
    await drainQueue({ now: () => new Date(Date.now() + 120_000) });
    const after = (await getItemRow(itemId))!;
    expect(after.stage).toBe("ready");
    expect(fromJson<ListingResult | null>(after.listing, null)?.title).toBe("Written again");
  });

  it("refuses to rewrite an item that is busy or not written", async () => {
    const { itemId: writing } = await makeItemWithPhotos(1);
    await applyStage(writing, "confirm");
    const busy = await rewritePOST(post(`/api/items/${writing}/rewrite`), params(writing));
    expect(busy.status).toBe(409);
    expect((await busy.json()).code).toBe("BUSY");

    const { itemId: grouped } = await makeItemWithPhotos(1);
    const notWritten = await rewritePOST(post(`/api/items/${grouped}/rewrite`), params(grouped));
    expect(notWritten.status).toBe(409);
    expect((await notWritten.json()).code).toBe("STAGE");
    expect(await jobsFor(grouped, "write_item")).toHaveLength(0);
  });

  it("re-checks prices for the edited listing without changing the revision", async () => {
    const itemId = await readyItem();
    const r0 = (await getItemRow(itemId))!.revision;
    const title = "Patagonia Better Sweater Fleece Jacket Mens Medium Gray";
    const r1 = await updateItem(itemId, r0, "edit-1", { listing: { ...preparedListing(), title } });
    let checked = "";
    setProvidersForTest(
      testProviders({
        comps: async (listing) => {
          checked = listing.title;
          return sampleComps(listing.title);
        },
      }),
    );

    const res = await recheckPOST(post(`/api/items/${itemId}/recheck-prices`), params(itemId));

    expect(res.status).toBe(200);
    expect((await getItemRow(itemId))!.compsStatus).toBe("loading");
    await drainQueue();
    const row = (await getItemRow(itemId))!;
    expect(checked).toBe(title);
    expect(row.compsStatus).toBe("ready");
    expect(row.revision).toBe(r1);
  });

  it("proposes a rewrite from the comps without saving it", async () => {
    const { itemId } = await makeReadyItem();
    const comps = {
      ...sampleComps("fleece"),
      sources: [{ id: "v1|1|0", title: "Patagonia Better Sweater", url: "https://www.ebay.com/itm/1", price: 60, condition: "3000" }],
    };
    await setItemFields(itemId, { comps: toJson(comps), compsStatus: "ready" });
    const before = (await getItemRow(itemId))!;
    let seen = 0;
    setProvidersForTest(
      testProviders({
        rewrite: async (listing, c) => {
          seen = c.sources!.length;
          return {
            title: "New title",
            description: `${listing.description} Better.`,
            references: 1,
            usage: [{ stage: "rewrite", model: "m", input: 7, output: 3, cacheRead: 0, cacheWrite: 0, ms: 1, ok: true }],
          };
        },
      }),
    );

    const res = await rewriteWithCompsPOST(post(`/api/items/${itemId}/rewrite-with-comps`), params(itemId));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, title: "New title", references: 1 });
    const stored = fromJson<ListingResult>(before.listing, { title: "", description: "" });
    expect(sameRewriteInputs(body.from, rewriteInputs(stored))).toBe(true);
    expect(body.description).toMatch(/Better\.$/);
    expect(seen).toBe(1);
    const after = (await getItemRow(itemId))!;
    expect(after.revision).toBe(before.revision);
    expect(after.listing).toBe(before.listing);
    // The call is added to the listing's AI cost.
    const usage = fromJson<{ stage: string }[]>(after.usage, []);
    expect(usage.map((u) => u.stage)).toEqual([...fromJson<{ stage: string }[]>(before.usage, []).map((u) => u.stage), "rewrite"]);
  });

  it("searches comps again for a rewrite when the stored ones are stale", async () => {
    const { itemId } = await makeReadyItem();
    const stored = {
      ...sampleComps("old"),
      sources: [{ id: "v1|1|0", title: "Old match", url: "https://www.ebay.com/itm/1", price: 60, condition: "3000" }],
    };
    await setItemFields(itemId, { comps: toJson(stored), compsStatus: "ready" });
    const before = (await getItemRow(itemId))!;
    const title = "Patagonia Better Sweater Fleece Jacket Mens Medium Gray";
    await updateItem(itemId, before.revision, "edit-1", { listing: { ...preparedListing(), title } });
    expect((await getItemRow(itemId))!.compsStatus).toBe("stale");
    let searched = "";
    let used = "";
    setProvidersForTest(
      testProviders({
        comps: async (listing) => {
          searched = listing.title;
          return {
            ...sampleComps(listing.title),
            sources: [{ id: "v1|2|0", title: "Fresh match", url: "https://www.ebay.com/itm/2", price: 70, condition: "3000" }],
          };
        },
        rewrite: async (_listing, c) => {
          used = c.sources![0].title;
          return { title: "New", description: "New.", references: 1, usage: [] };
        },
      }),
    );

    const res = await rewriteWithCompsPOST(post(`/api/items/${itemId}/rewrite-with-comps`), params(itemId));

    expect(res.status).toBe(200);
    expect(searched).toBe(title);
    expect(used).toBe("Fresh match");
    // The stored price check is untouched.
    const row = (await getItemRow(itemId))!;
    expect(row.compsStatus).toBe("stale");
    expect(row.comps).toBe(toJson(stored));
  });

  it("keeps a locked title and sends the seller's instructions and locks with a comps rewrite", async () => {
    const { itemId } = await makeReadyItem();
    const listing = fromJson<ListingResult>((await getItemRow(itemId))!.listing, { title: "", description: "" });
    await setItemFields(itemId, {
      comps: toJson({
        ...sampleComps("fleece"),
        sources: [{ id: "v1|1|0", title: "Patagonia Better Sweater", url: "https://www.ebay.com/itm/1", price: 60, condition: "3000" }],
      }),
      compsStatus: "ready",
      locks: toJson({ title: listing.title }),
      aiInstructions: "Mention the zip pulls.",
    });
    let context: { instructions?: string; lockedFacts?: string } | undefined;
    setProvidersForTest(
      testProviders({
        rewrite: async (_l, _c, _m, ctx) => {
          context = ctx;
          return { title: "Model's title", description: "Model's description.", references: 1, usage: [] };
        },
      }),
    );

    const res = await rewriteWithCompsPOST(post(`/api/items/${itemId}/rewrite-with-comps`), params(itemId));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.title).toBe(listing.title);
    expect(body.description).toBe("Model's description.");
    expect(context?.instructions).toBe("Mention the zip pulls.");
    expect(context?.lockedFacts).toContain(`Title: ${listing.title}`);
  });

  it("refuses a comps rewrite when the title and description are both locked", async () => {
    const { itemId } = await makeReadyItem();
    await setItemFields(itemId, {
      comps: toJson({
        ...sampleComps("fleece"),
        sources: [{ id: "v1|1|0", title: "Patagonia Better Sweater", url: "https://www.ebay.com/itm/1", price: 60, condition: "3000" }],
      }),
      compsStatus: "ready",
      locks: toJson({ title: "T", description: "D" }),
    });
    const res = await rewriteWithCompsPOST(post(`/api/items/${itemId}/rewrite-with-comps`), params(itemId));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/both locked/);
  });

  it("refuses a rewrite without comparable listings", async () => {
    const { itemId } = await makeReadyItem();
    const res = await rewriteWithCompsPOST(post(`/api/items/${itemId}/rewrite-with-comps`), params(itemId));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("STAGE");
  });

  it("refuses a price check before the listing is written", async () => {
    const { itemId } = await makeItemWithPhotos(1);
    const res = await recheckPOST(post(`/api/items/${itemId}/recheck-prices`), params(itemId));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("STAGE");
  });

  it("reports a conflict when an edit lands between the action's read and its write", async () => {
    const itemId = await readyItem();
    const before = (await getItemRow(itemId))!;
    // Simulate a concurrent PATCH landing right after recheckPrices reads the
    // item but before its own locked write, by making that read itself the
    // trigger for the edit.
    vi.mocked(getItemRow).mockImplementationOnce(async (id) => {
      await updateItem(id, before.revision, "concurrent-edit", { name: "renamed concurrently" });
      return before;
    });

    const res = await recheckPOST(post(`/api/items/${itemId}/recheck-prices`), params(itemId));

    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("CONFLICT");
    const row = (await getItemRow(itemId))!;
    expect(row.name).toBe("renamed concurrently");
    // The write never happened: recheckPrices's own compsStatus change was
    // rejected before it could be applied.
    expect(row.compsStatus).toBe("ready");
  });

  describe("sold prices", () => {
    beforeEach(() => {
      process.env.SOLDCOMPS_API_KEY = "sc_test";
    });
    afterEach(() => {
      delete process.env.SOLDCOMPS_API_KEY;
    });
    const storedSold = async (id: string) =>
      fromJson<SoldCompsSummary | null>((await getItemRow(id))!.soldComps, null);

    it("saves one check without changing the revision", async () => {
      const itemId = await readyItem();
      const before = (await getItemRow(itemId))!;
      let searches = 0;
      setProvidersForTest(testProviders({
        soldComps: async (listing) => {
          searches++;
          return sampleSoldComps(listing.title);
        },
      }));

      const res = await soldPOST(post(`/api/items/${itemId}/sold-comps`), params(itemId));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.soldComps.median).toBe(38);
      expect(searches).toBe(1);
      const after = (await getItemRow(itemId))!;
      expect(after.revision).toBe(before.revision);
      expect((await storedSold(itemId))?.query).toBe(sampleListing().title);
      // Not a queued job: nothing else runs, and draining doesn't search again.
      await drainQueue();
      expect(searches).toBe(1);
    });

    it("keeps the check through a listing edit and a re-prepare", async () => {
      const itemId = await readyItem();
      await soldPOST(post(`/api/items/${itemId}/sold-comps`), params(itemId));
      const r0 = (await getItemRow(itemId))!.revision;
      await updateItem(itemId, r0, "edit-sold", {
        listing: { ...preparedListing(), title: "Edited after the sold check" },
      });
      expect(await storedSold(itemId)).not.toBeNull();
      await preparePOST(post(`/api/items/${itemId}/prepare`), params(itemId));
      await drainQueue();
      const row = (await getItemRow(itemId))!;
      expect(row.stage).toBe("ready");
      expect((await storedSold(itemId))?.median).toBe(38);
    });

    it("drops the check when the listing is written again from the photos", async () => {
      const itemId = await readyItem();
      await soldPOST(post(`/api/items/${itemId}/sold-comps`), params(itemId));
      expect(await storedSold(itemId)).not.toBeNull();
      await rewritePOST(post(`/api/items/${itemId}/rewrite`), params(itemId));
      await drainQueue();
      const row = (await getItemRow(itemId))!;
      expect(row.stage).toBe("ready");
      expect(row.soldComps).toBeNull();
    });

    it("doesn't save a check onto a listing rewritten while it ran", async () => {
      const itemId = await readyItem();
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      setProvidersForTest(testProviders({
        soldComps: async (listing) => {
          await held;
          return sampleSoldComps(listing.title);
        },
      }));
      const check = soldPOST(post(`/api/items/${itemId}/sold-comps`), params(itemId));
      await new Promise((r) => setTimeout(r, 50));
      expect((await rewritePOST(post(`/api/items/${itemId}/rewrite`), params(itemId))).status).toBe(200);
      await drainQueue();
      expect((await getItemRow(itemId))!.stage).toBe("ready");
      release();

      const res = await check;
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/listing was replaced/);
      expect((await getItemRow(itemId))!.soldComps).toBeNull();
    });

    it("saves a check when the listing was only edited while it ran", async () => {
      const itemId = await readyItem();
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      setProvidersForTest(testProviders({
        soldComps: async (listing) => {
          await held;
          return sampleSoldComps(listing.title);
        },
      }));
      const check = soldPOST(post(`/api/items/${itemId}/sold-comps`), params(itemId));
      await new Promise((r) => setTimeout(r, 50));
      const r0 = (await getItemRow(itemId))!.revision;
      await updateItem(itemId, r0, "edit-during-check", {
        listing: { ...preparedListing(), title: "Edited during the check" },
      });
      release();

      expect((await check).status).toBe(200);
      expect((await storedSold(itemId))?.median).toBe(38);
    });

    it("refuses an item that is busy or not written, without searching", async () => {
      let searches = 0;
      setProvidersForTest(testProviders({
        soldComps: async (listing) => {
          searches++;
          return sampleSoldComps(listing.title);
        },
      }));
      const { itemId: writing } = await makeItemWithPhotos(1);
      await applyStage(writing, "confirm");
      const busy = await soldPOST(post(`/api/items/${writing}/sold-comps`), params(writing));
      expect(busy.status).toBe(409);
      expect((await busy.json()).code).toBe("BUSY");

      const { itemId: grouped } = await makeItemWithPhotos(1);
      const notWritten = await soldPOST(post(`/api/items/${grouped}/sold-comps`), params(grouped));
      expect(notWritten.status).toBe(409);
      expect((await notWritten.json()).code).toBe("STAGE");
      expect(searches).toBe(0);
    });

    it("refuses a second check while one is running", async () => {
      const itemId = await readyItem();
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      setProvidersForTest(testProviders({
        soldComps: async (listing) => {
          await held;
          return sampleSoldComps(listing.title);
        },
      }));
      const first = soldPOST(post(`/api/items/${itemId}/sold-comps`), params(itemId));
      await new Promise((r) => setTimeout(r, 50));
      const second = await soldPOST(post(`/api/items/${itemId}/sold-comps`), params(itemId));
      expect(second.status).toBe(409);
      expect((await second.json()).error).toMatch(/already being checked/);
      release();
      expect((await first).status).toBe(200);
    });

    it("passes SoldComps' message through and keeps the previous check", async () => {
      const itemId = await readyItem();
      await soldPOST(post(`/api/items/${itemId}/sold-comps`), params(itemId));
      setProvidersForTest(testProviders({
        soldComps: async () => {
          throw new SoldCompsError("SoldComps monthly limit reached (resets Oct 12).", 429);
        },
      }));
      const res = await soldPOST(post(`/api/items/${itemId}/sold-comps`), params(itemId));
      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({ ok: false, code: "SOLDCOMPS", error: "SoldComps monthly limit reached (resets Oct 12)." });
      expect((await storedSold(itemId))?.median).toBe(38);
    });

    it("answers 503 when SoldComps isn't set up", async () => {
      delete process.env.SOLDCOMPS_API_KEY;
      const itemId = await readyItem();
      const res = await soldPOST(post(`/api/items/${itemId}/sold-comps`), params(itemId));
      expect(res.status).toBe(503);
      expect((await res.json()).error).toMatch(/SOLDCOMPS_API_KEY/);
    });
  });
});
