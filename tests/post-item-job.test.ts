import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { CATEGORY_ID, fakeEbay, jobsFor, makeReadyItem, sampleShipping } from "./helpers/pipeline";
import { applyStage, getItemRow, setItemFields } from "@/lib/server/items";
import { drainQueue } from "@/lib/server/worker";
import { claimNext, CLAIM_MS, MAX_POST_TRANSIENT_FAILURES, RetryLaterError, StaleJobError } from "@/lib/server/queue";
import { setProvidersForTest } from "@/lib/server/providers";
import { registerAllHandlers } from "@/lib/server/jobs";
import { handle as handlePost, EBAY_NOT_CONNECTED } from "@/lib/server/jobs/post-item";
import { retryItem } from "@/lib/server/item-actions";
import { fromJson, toJson } from "@/lib/server/json";
import { toItemView } from "@/lib/server/views";
import type { PreparedCategory } from "@/lib/types";
import type { PublishResult } from "@/lib/ebay/publish";

const HOUR = 3_600_000;
const later = (ms: number) => () => new Date(Date.now() + ms);

// What POST /api/items/:id/post does after its checks (tested in Task 9's
// route tests); used here so a test can queue a post without them. Moves the
// item and enqueues its job in one transaction, like the real route does.
async function startPosting(itemId: string): Promise<void> {
  await applyStage(itemId, "post", {}, undefined, { kind: "post_item" });
}

describe.skipIf(!hasTestDb)("post_item job", () => {
  useTestDatabase();

  beforeAll(() => registerAllHandlers());
  beforeEach(async () => {
    process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "lister-post-"));
    vi.stubEnv("SESSION_SECRET", "s".repeat(64));
    await resetTables();
  });
  afterEach(() => {
    setProvidersForTest(null);
    vi.unstubAllEnvs();
  });

  it("uploads photos in chunks of 12, publishes, and records the eBay ids", async () => {
    const ebay = fakeEbay();
    setProvidersForTest(ebay.providers);
    const { itemId, photoIds } = await makeReadyItem({ photos: 14 });
    const sku = (await getItemRow(itemId))!.sku;
    await startPosting(itemId);

    expect(await drainQueue()).toBe(1);

    expect(ebay.state.uploads).toEqual([
      { sku, offset: 0, count: 12 },
      { sku, offset: 12, count: 2 },
    ]);
    const [input] = ebay.state.publishes;
    expect(input.sku).toBe(sku);
    expect(input.expectedPhotoCount).toBe(14);
    expect(input.imageUrls).toHaveLength(14);
    expect(input.review?.categoryId).toBe(CATEGORY_ID);
    expect(input.shipping).toEqual(sampleShipping);
    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("posted");
    expect(row.ebayListingId).toBe("110000001");
    expect(row.ebayOfferId).toBe("55001");
    expect(row.postedAt).toBeInstanceOf(Date);
    expect(row.error).toBeNull();
    expect(fromJson<string[]>(row.postWarnings, [])).toEqual([
      "eBay's aspect schema was unavailable; published with generic specifics.",
    ]);
    expect(fromJson<string[]>(row.imageUrls, [])).toEqual(input.imageUrls);
    expect(fromJson<string[]>(row.uploadedPhotoIds, [])).toEqual(photoIds);
    // An opaque "<sku>#<claimedUntilMs>" token, not the raw SKU.
    expect(row.publicationAttemptSku).toMatch(new RegExp(`^${sku}#\\d+$`));
  });

  it("persists the inventory claim across an ambiguous failure and manual retry", async () => {
    const ebay = fakeEbay();
    let calls = 0;
    const { itemId } = await makeReadyItem();
    const sku = (await getItemRow(itemId))!.sku;
    setProvidersForTest({
      ...ebay.providers,
      publish: async (token, input) => {
        if (calls++ === 0) {
          expect(input.inventoryClaimedSku).toBeNull();
          await input.onInventoryClaimed!();
          expect((await getItemRow(itemId))!.inventoryClaimedSku).toBe(sku);
        } else {
          expect(input.inventoryClaimedSku).toBe(sku);
        }
        if (calls <= MAX_POST_TRANSIENT_FAILURES)
          throw new RetryLaterError("response lost after inventory PUT");
        return ebay.providers.publish(token, input);
      },
    });
    await startPosting(itemId);
    for (let i = 0; i < MAX_POST_TRANSIENT_FAILURES; i++)
      await drainQueue({ maxJobs: 1, now: later(HOUR * (i + 1)) });
    expect((await getItemRow(itemId))!.stage).toBe("post_error");
    await retryItem(itemId);
    await drainQueue();
    expect((await getItemRow(itemId))!.stage).toBe("posted");
    expect((await getItemRow(itemId))!.inventoryClaimedSku).toBe(sku);
  });

  it("rejects a foreign draft immediately and does not turn retry into ownership", async () => {
    const ebay = fakeEbay();
    const publish = vi.fn(async (_token, input) => {
      expect(input.inventoryClaimedSku).toBeNull();
      return { success: false, sku: input.sku, skuConflict: true, error: "Foreign draft; nothing overwritten." };
    });
    setProvidersForTest({ ...ebay.providers, publish });
    const { itemId } = await makeReadyItem();
    await startPosting(itemId);
    await drainQueue();
    expect((await getItemRow(itemId))!).toMatchObject({
      stage: "post_error", inventoryClaimedSku: null, publicationAttemptSku: null,
      ebayListingId: null, error: "Foreign draft; nothing overwritten.",
    });
    expect((await jobsFor(itemId, "post_item"))[0]).toMatchObject({ state: "done", attempts: 0 });
    await retryItem(itemId);
    await drainQueue();
    expect((await getItemRow(itemId))!.stage).toBe("post_error");
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("posts an item that sat in ready for 30 hours by re-signing its preparation", async () => {
    const ebay = fakeEbay();
    setProvidersForTest(ebay.providers);
    const { itemId } = await makeReadyItem({ preparedAt: Date.now() - 30 * HOUR });
    const stored = fromJson<PreparedCategory | null>((await getItemRow(itemId))!.preparation, null)!;
    expect(stored.expiresAt).toBeLessThan(Date.now()); // the stored receipt expired 7 hours ago
    await startPosting(itemId);

    await drainQueue();

    expect((await getItemRow(itemId))!.stage).toBe("posted");
    expect(ebay.state.publishes[0].review!.expiresAt).toBeGreaterThan(Date.now());
  });

  it("waits for eBay to be connected without spending an attempt", async () => {
    const ebay = fakeEbay();
    ebay.state.token = null;
    setProvidersForTest(ebay.providers);
    const { itemId, photoIds } = await makeReadyItem();
    await startPosting(itemId);

    await drainQueue({ maxJobs: 1 });

    const [job] = await jobsFor(itemId, "post_item");
    expect(job.state).toBe("queued");
    expect(job.attempts).toBe(0);
    expect(job.runAfter.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
    const waiting = (await getItemRow(itemId))!;
    expect(waiting.stage).toBe("posting");
    expect(waiting.error).toBe(EBAY_NOT_CONNECTED);
    expect(toItemView(waiting, photoIds).postError).toBe("Connect eBay to post");
    expect(ebay.state.uploads).toHaveLength(0);
    expect(ebay.state.publishes).toHaveLength(0);

    ebay.state.token = "test-user-token";
    await drainQueue({ now: later(6 * 60_000) });

    const posted = (await getItemRow(itemId))!;
    expect(posted.stage).toBe("posted");
    expect(posted.error).toBeNull();
  });

  it("unlocks a persistently failing post, displays the error, and allows a fresh retry", async () => {
    const ebay = fakeEbay();
    let unavailable = true;
    const message = "Inventory item rejected (eBay error 25001): Temporary eBay error. Wait a minute and hit Post again.";
    setProvidersForTest({ ...ebay.providers, publish: async (token, input) => {
      if (unavailable) throw new RetryLaterError(message);
      return ebay.providers.publish(token, input);
    } });
    const { itemId, photoIds } = await makeReadyItem();
    await startPosting(itemId);
    for (let n = 0; n < MAX_POST_TRANSIENT_FAILURES; n++) {
      const [job] = await jobsFor(itemId, "post_item");
      await drainQueue({ now: () => job.runAfter, maxJobs: 1 });
      expect((await getItemRow(itemId))!.stage).toBe(n + 1 === MAX_POST_TRANSIENT_FAILURES ? "post_error" : "posting");
    }
    const failed = (await getItemRow(itemId))!;
    expect(toItemView(failed, photoIds).postError).toBe(message);
    const [job] = await jobsFor(itemId, "post_item");
    expect(job).toMatchObject({ state: "failed", transientRetries: MAX_POST_TRANSIENT_FAILURES });
    unavailable = false;
    await retryItem(itemId);
    await drainQueue();
    expect((await getItemRow(itemId))!.stage).toBe("posted");
    expect(ebay.state.listingsCreated).toBe(1);
  });

  it("can wait beyond the failure budget for connection, then post automatically", async () => {
    const ebay = fakeEbay();
    ebay.state.token = null;
    setProvidersForTest(ebay.providers);
    const { itemId } = await makeReadyItem();
    await startPosting(itemId);
    for (let n = 0; n < MAX_POST_TRANSIENT_FAILURES + 2; n++) {
      const [job] = await jobsFor(itemId, "post_item");
      await drainQueue({ now: () => job.runAfter, maxJobs: 1 });
    }
    const [waiting] = await jobsFor(itemId, "post_item");
    expect(waiting).toMatchObject({ state: "queued", transientRetries: 0 });
    expect((await getItemRow(itemId))!.error).toBe(EBAY_NOT_CONNECTED);
    ebay.state.token = "test-user-token";
    await drainQueue({ now: () => waiting.runAfter, maxJobs: 1 });
    expect((await getItemRow(itemId))!.stage).toBe("posted");
  });

  it("does not create a second listing when the process dies after publishing", async () => {
    const ebay = fakeEbay();
    let dieAfterPublish = true;
    let reachedPublish!: () => void;
    const published = new Promise<void>((resolve) => (reachedPublish = resolve));
    setProvidersForTest({
      ...ebay.providers,
      publish: async (token, input) => {
        const result = await ebay.providers.publish(token, input);
        if (dieAfterPublish) {
          dieAfterPublish = false;
          reachedPublish();
          // eBay has the listing, but this run never returns: the container died.
          return new Promise<PublishResult>(() => {});
        }
        return result;
      },
    });
    const { itemId } = await makeReadyItem();
    await startPosting(itemId);
    const job = await claimNext("post_item");
    expect(job).not.toBeNull();
    void handlePost(job!);
    await published;
    expect(ebay.state.listingsCreated).toBe(1);

    // After the 10-minute claim expires, the job is reclaimed and runs again.
    expect(await drainQueue({ now: later(CLAIM_MS + 60_000) })).toBe(1);

    expect(ebay.state.publishes).toHaveLength(2);
    expect(ebay.state.listingsCreated).toBe(1);
    expect(ebay.state.uploads).toHaveLength(1); // second run reused the uploaded photos
    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("posted");
    expect(row.ebayListingId).toBe("110000001");
    expect(row.ebayOfferId).toBe("55001");
  });

  it("adopts the listing when an overlapping reclaimed run publishes first, and the original run's later completion doesn't break anything", async () => {
    const ebay = fakeEbay();
    let pauseFirstCall = true;
    let reachedPublish!: () => void;
    const published = new Promise<void>((resolve) => (reachedPublish = resolve));
    let releaseFirstCall!: () => void;
    const paused = new Promise<void>((resolve) => (releaseFirstCall = resolve));
    setProvidersForTest({
      ...ebay.providers,
      publish: async (token, input) => {
        const result = await ebay.providers.publish(token, input);
        if (pauseFirstCall) {
          pauseFirstCall = false;
          reachedPublish();
          await paused; // stall run A right after eBay actually created the listing
        }
        return result;
      },
    });
    const { itemId } = await makeReadyItem();
    await startPosting(itemId);

    const jobA = await claimNext("post_item");
    expect(jobA).not.toBeNull();
    const runA = handlePost(jobA!);
    await published;
    expect(ebay.state.listingsCreated).toBe(1);
    expect((await getItemRow(itemId))!.stage).toBe("posting"); // A hasn't finished yet

    // A's claim expired without it ever finishing; B reclaims the same job
    // with its own token (a different claimedUntil).
    const jobB = await claimNext("post_item", new Date(Date.now() + CLAIM_MS + 60_000));
    expect(jobB).not.toBeNull();
    expect(jobB!.claimedUntil!.getTime()).not.toBe(jobA!.claimedUntil!.getTime());
    await handlePost(jobB!);

    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("posted");
    expect(row.ebayListingId).toBe("110000001");
    expect(ebay.state.listingsCreated).toBe(1); // still just the one listing

    // A's long-delayed publish call finally returns its own (correct, but now
    // stale) success. The item it's about to record is already posted, so
    // its own completion is refused, not a silent overwrite.
    releaseFirstCall();
    await expect(runA).rejects.toThrow();

    const after = (await getItemRow(itemId))!;
    expect(after.stage).toBe("posted");
    expect(after.ebayListingId).toBe("110000001");
  });

  it("never lets a run that lost its claim publish or fail the item as foreign when a reclaiming run's listing went live first (N1)", async () => {
    const ebay = fakeEbay();
    // Run A stalls inside its photo upload; run B's publish goes live and then
    // B's process dies before it can record anything.
    let stallFirstUpload = true;
    let reachedUpload!: () => void;
    const uploading = new Promise<void>((resolve) => (reachedUpload = resolve));
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => (releaseUpload = resolve));
    let crashFirstPublish = true;
    let reachedPublish!: () => void;
    const published = new Promise<void>((resolve) => (reachedPublish = resolve));
    setProvidersForTest({
      ...ebay.providers,
      uploadPhotos: async (token, images, sku, offset) => {
        if (stallFirstUpload) {
          stallFirstUpload = false;
          reachedUpload();
          await uploadGate;
        }
        return ebay.providers.uploadPhotos(token, images, sku, offset);
      },
      publish: async (token, input) => {
        const result = await ebay.providers.publish(token, input);
        if (crashFirstPublish) {
          crashFirstPublish = false;
          reachedPublish();
          return new Promise<PublishResult>(() => {}); // B dies after eBay created the listing
        }
        return result;
      },
    });
    const { itemId } = await makeReadyItem();
    const sku = (await getItemRow(itemId))!.sku;
    await startPosting(itemId);

    const jobA = await claimNext("post_item");
    const runA = handlePost(jobA!);
    await uploading; // A holds the only marker token, and is stuck in the upload
    expect((await getItemRow(itemId))!.publicationAttemptSku).toBe(`${sku}#${jobA!.claimedUntil!.getTime()}`);

    // A's claim expires; B reclaims, publishes live, and dies.
    const jobB = await claimNext("post_item", new Date(Date.now() + CLAIM_MS + 60_000));
    expect(jobB).not.toBeNull();
    void handlePost(jobB!);
    await published;
    expect(ebay.state.listingsCreated).toBe(1);
    // B's claim found A's token, so the marker is now contested for good.
    expect((await getItemRow(itemId))!.publicationAttemptSku).toBe(`${sku}#*`);

    // A resumes. It lost its claim, so it must stop before calling eBay — and
    // must not declare B's live listing foreign.
    releaseUpload();
    await expect(runA).rejects.toBeInstanceOf(StaleJobError);
    expect(ebay.state.publishes).toHaveLength(1); // only B's
    const afterA = (await getItemRow(itemId))!;
    expect(afterA.stage).toBe("posting");
    expect(afterA.error).toBeNull();
    expect(afterA.publicationAttemptSku).toBe(`${sku}#*`);

    // B's claim expires in turn; the next run adopts B's listing.
    expect(await drainQueue({ now: later(3 * CLAIM_MS) })).toBe(1);
    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("posted");
    expect(row.ebayListingId).toBe("110000001");
    expect(ebay.state.listingsCreated).toBe(1);
    const [job] = await jobsFor(itemId, "post_item");
    expect(job.state).toBe("done");
  });

  it("never calls eBay from a run whose claim was taken over, even before anyone else published", async () => {
    const ebay = fakeEbay();
    let stallFirstUpload = true;
    let reachedUpload!: () => void;
    const uploading = new Promise<void>((resolve) => (reachedUpload = resolve));
    let releaseUpload!: () => void;
    const uploadGate = new Promise<void>((resolve) => (releaseUpload = resolve));
    setProvidersForTest({
      ...ebay.providers,
      uploadPhotos: async (token, images, sku, offset) => {
        if (stallFirstUpload) {
          stallFirstUpload = false;
          reachedUpload();
          await uploadGate;
        }
        return ebay.providers.uploadPhotos(token, images, sku, offset);
      },
    });
    const { itemId } = await makeReadyItem();
    await startPosting(itemId);

    // Claim taken over before A even starts: A doesn't upload or publish.
    const stale = await claimNext("post_item");
    const takeover = await claimNext("post_item", new Date(Date.now() + CLAIM_MS + 60_000));
    expect(takeover).not.toBeNull();
    await expect(handlePost(stale!)).rejects.toBeInstanceOf(StaleJobError);
    expect(ebay.state.uploads).toHaveLength(0);
    expect(ebay.state.publishes).toHaveLength(0);

    // Claim taken over mid-upload: A finishes uploading but never publishes.
    const runTakeover = handlePost(takeover!);
    await uploading;
    const third = await claimNext("post_item", new Date(Date.now() + 2 * CLAIM_MS + 120_000));
    expect(third).not.toBeNull();
    releaseUpload();
    await expect(runTakeover).rejects.toBeInstanceOf(StaleJobError);
    expect(ebay.state.publishes).toHaveLength(0);
    expect((await getItemRow(itemId))!.stage).toBe("posting");

    // The run that does hold the claim posts exactly once.
    await handlePost(third!);
    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("posted");
    expect(ebay.state.publishes).toHaveLength(1);
    expect(ebay.state.listingsCreated).toBe(1);
  });

  // Documents a known residual gap: an attempt that fails before ever
  // reaching eBay (a validation error, not alreadyListed) still leaves this
  // run's own token recorded, so a later run's genuinely different
  // alreadyListed answer for the same SKU is indistinguishable, at the marker
  // level, from this item's own earlier attempt having actually landed. This
  // is accepted because allocateSku's guard (settings.ts) makes a real SKU
  // collision unreachable in practice — the scenario this test forces can't
  // occur with a SKU this app itself allocated.
  it("adopts a later live listing after an earlier attempt failed before ever reaching eBay (documented residual case)", async () => {
    const ebay = fakeEbay();
    let firstCall = true;
    setProvidersForTest({
      ...ebay.providers,
      publish: async (_token, input) => {
        if (firstCall) {
          firstCall = false;
          // Fails before ever creating (or checking) anything on eBay's
          // side — a rejected condition, a policy error — not alreadyListed.
          throw new Error("Offer rejected: condition not accepted for this category.");
        }
        return {
          success: false,
          sku: input.sku,
          alreadyListed: true,
          listingId: "999999999",
          offerId: "88888",
        };
      },
    });
    const { itemId } = await makeReadyItem();
    await startPosting(itemId);

    await drainQueue({ maxJobs: 1 }); // attempt 1: fails before eBay; marker written but stale
    expect((await getItemRow(itemId))!.stage).toBe("posting");

    await drainQueue({ now: later(HOUR) }); // attempt 2: alreadyListed, own token differs, adopts

    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("posted");
    expect(row.ebayListingId).toBe("999999999");
  });

  it("fails a first-ever post for good instead of adopting an unrelated listing already live under the SKU, and a retry hits the same collision", async () => {
    const ebay = fakeEbay();
    // Not fakeEbay's own dedup path: this item has never attempted this SKU
    // before (e.g. the SKU counter rewound after a restore and collided with
    // a pre-migration listing eBay already has live) — every call reports the
    // same foreign listing as live, exactly as a real collision would.
    setProvidersForTest({
      ...ebay.providers,
      publish: async (_token, input) => {
        ebay.state.publishes.push(input);
        return {
          success: false,
          sku: input.sku,
          alreadyListed: true,
          listingId: "999999999",
          offerId: "88888",
          error: "This SKU is already live.",
        };
      },
    });
    const { itemId } = await makeReadyItem();
    const sku = (await getItemRow(itemId))!.sku;
    await startPosting(itemId);

    // Finishes on the very first attempt — no counted-attempt retry loop for
    // a collision that can't resolve itself.
    expect(await drainQueue()).toBe(1);

    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("post_error");
    expect(row.error).toBe(
      `A listing with SKU ${sku} is already live on eBay and wasn't posted by this item — check it on eBay.`,
    );
    expect(row.publicationAttemptSku).toBeNull();
    expect(row.ebayListingId).toBeNull();
    expect(ebay.state.listingsCreated).toBe(0);
    const [job] = await jobsFor(itemId, "post_item");
    expect(job.state).toBe("done");
    expect(job.attempts).toBe(0);

    // A manual retry writes the marker fresh (it's null again after the
    // clear above) and hits the exact same collision — it must not be
    // mistaken for this item's own earlier attempt just because a marker was
    // briefly set and cleared once already.
    await retryItem(itemId);
    expect(await drainQueue()).toBe(1);

    const retried = (await getItemRow(itemId))!;
    expect(retried.stage).toBe("post_error");
    expect(retried.publicationAttemptSku).toBeNull();
    expect(retried.ebayListingId).toBeNull();
    expect(ebay.state.listingsCreated).toBe(0);
  });

  it("clears the stale 'Connect eBay to post' message once a token is obtained, even if the upload then fails", async () => {
    const ebay = fakeEbay();
    ebay.state.token = null;
    setProvidersForTest(ebay.providers);
    const { itemId } = await makeReadyItem();
    await startPosting(itemId);

    await drainQueue({ maxJobs: 1 });
    expect((await getItemRow(itemId))!.error).toBe(EBAY_NOT_CONNECTED);

    ebay.state.token = "test-user-token";
    setProvidersForTest({
      ...ebay.providers,
      uploadPhotos: async () => {
        throw new Error("eBay upload failed: network blip");
      },
    });

    await drainQueue({ now: later(6 * 60_000) });

    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("posting"); // still retrying the upload failure
    expect(row.error).toBeNull(); // the stale "Connect eBay to post" reason is gone
    const [job] = await jobsFor(itemId, "post_item");
    expect(job.attempts).toBe(1);
    expect(job.lastError).toContain("network blip");
  });

  it("retries a post that crashed for all 3 attempts after its first publish already went live, without duplicating it", async () => {
    const ebay = fakeEbay();
    let crashesLeft = 3;
    setProvidersForTest({
      ...ebay.providers,
      publish: async (token, input) => {
        const result = await ebay.providers.publish(token, input);
        if (crashesLeft > 0) {
          crashesLeft--;
          // eBay accepted (or already had) the listing, but the process died
          // right after — every one of this job's 3 attempts, not just the
          // first.
          throw new Error("simulated crash right after eBay accepted the listing");
        }
        return result;
      },
    });
    const { itemId } = await makeReadyItem();
    await startPosting(itemId);

    for (const n of [1, 2, 3]) await drainQueue({ now: later(n * HOUR) });

    expect(ebay.state.listingsCreated).toBe(1); // the first attempt did go live
    const failed = (await getItemRow(itemId))!;
    expect(failed.stage).toBe("post_error");

    await retryItem(itemId);
    await drainQueue({ now: later(4 * HOUR) });

    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("posted");
    expect(row.ebayListingId).toBe("110000001");
    expect(row.ebayOfferId).toBe("55001");
    expect(ebay.state.listingsCreated).toBe(1); // never duplicated
  });

  it("skips the photo upload when the current photos are already on eBay", async () => {
    const ebay = fakeEbay();
    setProvidersForTest(ebay.providers);
    const { itemId, photoIds } = await makeReadyItem();
    const urls = photoIds.map((_, i) => `https://i.ebayimg.com/images/g/earlier-${i + 1}.jpg`);
    await setItemFields(itemId, { imageUrls: toJson(urls), uploadedPhotoIds: toJson(photoIds) });
    await startPosting(itemId);

    await drainQueue();

    expect(ebay.state.uploads).toHaveLength(0);
    expect(ebay.state.publishes[0].imageUrls).toEqual(urls);
    expect((await getItemRow(itemId))!.stage).toBe("posted");
  });

  it("uploads again when the photos changed since the last upload", async () => {
    const ebay = fakeEbay();
    setProvidersForTest(ebay.providers);
    const { itemId, photoIds } = await makeReadyItem();
    await setItemFields(itemId, {
      imageUrls: toJson(["https://i.ebayimg.com/images/g/old-1.jpg", "https://i.ebayimg.com/images/g/old-2.jpg"]),
      uploadedPhotoIds: toJson(photoIds.slice(0, 2)),
    });
    await startPosting(itemId);

    await drainQueue();

    expect(ebay.state.uploads).toHaveLength(1);
    expect(ebay.state.uploads[0].count).toBe(3);
    expect((await getItemRow(itemId))!.stage).toBe("posted");
  });

  it("moves the item to post_error after eBay rejects it three times", async () => {
    const ebay = fakeEbay();
    ebay.state.reject = "Offer rejected; review the draft: The item category is invalid.";
    setProvidersForTest(ebay.providers);
    const { itemId } = await makeReadyItem();
    await startPosting(itemId);

    for (const n of [1, 2, 3]) await drainQueue({ now: later(n * HOUR) });

    expect(ebay.state.publishes).toHaveLength(3);
    expect(ebay.state.uploads).toHaveLength(1);
    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("post_error");
    expect(row.error).toBe("Offer rejected; review the draft: The item category is invalid.");
    const [job] = await jobsFor(itemId, "post_item");
    expect(job.state).toBe("failed");
    expect(job.attempts).toBe(3);
  });

  it("fails the post without calling eBay when the draft is incomplete", async () => {
    const ebay = fakeEbay();
    setProvidersForTest(ebay.providers);
    const { itemId } = await makeReadyItem({ listing: { suggested_price: "" } });
    await startPosting(itemId); // bypasses the endpoint's own check

    await drainQueue({ maxJobs: 1 });

    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("post_error");
    expect(row.error).toContain("Enter a positive price.");
    expect(ebay.state.uploads).toHaveLength(0);
    expect(ebay.state.publishes).toHaveLength(0);
    const [job] = await jobsFor(itemId, "post_item");
    expect(job.state).toBe("done");
    expect(job.attempts).toBe(0);
  });
});
