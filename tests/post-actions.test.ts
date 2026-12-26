import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { fakeEbay, jobsFor, makeItemWithPhotos, makeReadyItem } from "./helpers/pipeline";
import { applyStage, getItemRow, setItemFields } from "@/lib/server/items";
import { setSetting } from "@/lib/server/settings";
import { drainQueue } from "@/lib/server/worker";
import { setProvidersForTest } from "@/lib/server/providers";
import { registerAllHandlers } from "@/lib/server/jobs";
import { POST as postPOST } from "@/app/api/items/[id]/post/route";
import { POST as postReadyPOST } from "@/app/api/items/post-ready/route";
import { POST as retryPOST } from "@/app/api/items/[id]/retry/route";

const HOUR = 3_600_000;
const later = (ms: number) => () => new Date(Date.now() + ms);

function post(pathname: string, body?: unknown): NextRequest {
  return new NextRequest(`https://lister.test${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-forwarded-for": crypto.randomUUID() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const params = (id: string) => ({ params: Promise.resolve({ id }) });

describe.skipIf(!hasTestDb)("post routes", () => {
  useTestDatabase();
  let ebay: ReturnType<typeof fakeEbay>;

  beforeAll(() => registerAllHandlers());
  beforeEach(async () => {
    process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), "lister-post-routes-"));
    vi.stubEnv("SESSION_SECRET", "s".repeat(64));
    await resetTables();
    ebay = fakeEbay();
    setProvidersForTest(ebay.providers);
  });
  afterEach(() => {
    setProvidersForTest(null);
    vi.unstubAllEnvs();
  });

  it("skips open must-fixes only for bulk posting, even after an edit", async () => {
    const { itemId } = await makeReadyItem();
    const other = await makeReadyItem();
    const review = (level: string) => JSON.stringify({
      status: "done", stale: true,
      problems: [{ level, field: "Title", problem: "Wrong model", fix: "Check label" }],
    });
    await setItemFields(itemId, { listingReview: review("must fix") });
    await setItemFields(other.itemId, { listingReview: review("worth checking") });
    const res = await postReadyPOST(post("/api/items/post-ready", {}));
    expect(await res.json()).toMatchObject({
      queued: 1, skipped: [{ id: itemId, issues: ["Must fix Title: Wrong model"] }],
    });
    expect(await jobsFor(itemId, "post_item")).toHaveLength(0);
    const single = await postPOST(post(`/api/items/${itemId}/post`), params(itemId));
    expect(single.status).toBe(200);
  });

  it.each(["waiting", "pending"])("skips %s reviews in bulk and cancels them for a single post", async (status) => {
    const { itemId } = await makeReadyItem();
    await setItemFields(itemId, { listingReview: JSON.stringify({ status, jobId: "unstarted" }) });
    const bulk = await postReadyPOST(post("/api/items/post-ready", {}));
    expect(await bulk.json()).toMatchObject({
      queued: 0, skipped: [{ id: itemId, issues: ["Listing review is still in progress."] }],
    });
    const single = await postPOST(post(`/api/items/${itemId}/post`), params(itemId));
    expect(single.status).toBe(200);
    expect((await getItemRow(itemId))!.listingReview).toBeNull();
  });

  it("ignores old must-fixes with reviews off", async () => {
    await setSetting("review_model", "off");
    const { itemId } = await makeReadyItem();
    await setItemFields(itemId, { listingReview: JSON.stringify({
      status: "done", problems: [{ level: "must fix", field: "Size", problem: "Wrong", fix: "Check label" }],
    }) });
    const bulk = await postReadyPOST(post("/api/items/post-ready", {}));
    expect(await bulk.json()).toMatchObject({ queued: 1, skipped: [] });
  });

  it("queues a ready item for posting", async () => {
    const { itemId } = await makeReadyItem();

    const res = await postPOST(post(`/api/items/${itemId}/post`), params(itemId));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("posting");
    const [job] = await jobsFor(itemId, "post_item");
    expect(job.state).toBe("queued");
    expect(job.subjectRevision).toBe(row.revision);
    await drainQueue();
    expect((await getItemRow(itemId))!.stage).toBe("posted");
  });

  it("returns 422 with the issues for an item missing a price", async () => {
    const { itemId } = await makeReadyItem({ listing: { suggested_price: "" } });

    const res = await postPOST(post(`/api/items/${itemId}/post`), params(itemId));

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.issues).toContain("Enter a positive price.");
    expect((await getItemRow(itemId))!.stage).toBe("ready");
    expect(await jobsFor(itemId, "post_item")).toHaveLength(0);
  });

  it("accepts a ready item whose preparation was signed 30 hours ago", async () => {
    const { itemId } = await makeReadyItem({ preparedAt: Date.now() - 30 * HOUR });
    const res = await postPOST(post(`/api/items/${itemId}/post`), params(itemId));
    expect(res.status).toBe(200);
  });

  it("refuses to post an item that is not ready", async () => {
    const { itemId: grouped } = await makeItemWithPhotos(1);
    const notReady = await postPOST(post(`/api/items/${grouped}/post`), params(grouped));
    expect(notReady.status).toBe(409);
    expect((await notReady.json()).code).toBe("STAGE");

    const { itemId: posting } = await makeReadyItem();
    await applyStage(posting, "post");
    const busy = await postPOST(post(`/api/items/${posting}/post`), params(posting));
    expect(busy.status).toBe(409);
    expect((await busy.json()).code).toBe("BUSY");
  });

  it("posts a post_error item again via POST /api/items/:id/post, not just retry", async () => {
    ebay.state.reject = "Offer rejected; review the draft: The item category is invalid.";
    const { itemId } = await makeReadyItem();
    await postPOST(post(`/api/items/${itemId}/post`), params(itemId));
    for (const n of [1, 2, 3]) await drainQueue({ now: later(n * HOUR) });
    expect((await getItemRow(itemId))!.stage).toBe("post_error");

    ebay.state.reject = null;
    const res = await postPOST(post(`/api/items/${itemId}/post`), params(itemId));

    expect(res.status).toBe(200);
    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("posting");
    const queued = (await jobsFor(itemId, "post_item")).filter((j) => j.state === "queued");
    expect(queued).toHaveLength(1);
    await drainQueue({ now: later(4 * HOUR) });
    expect((await getItemRow(itemId))!.stage).toBe("posted");
    expect(ebay.state.listingsCreated).toBe(1);
  });

  it("posts every ready item and reports the ones it skipped", async () => {
    const good = await makeReadyItem();
    const noPrice = await makeReadyItem({ listing: { suggested_price: "" } });
    const grouped = await makeItemWithPhotos(1);

    const res = await postReadyPOST(post("/api/items/post-ready", {}));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.queued).toBe(1);
    expect(body.skipped).toEqual([{ id: noPrice.itemId, issues: ["Enter a positive price."] }]);
    await drainQueue();
    expect((await getItemRow(good.itemId))!.stage).toBe("posted");
    expect((await getItemRow(noPrice.itemId))!.stage).toBe("ready");
    expect((await getItemRow(grouped.itemId))!.stage).toBe("grouped");
  });

  it("posts only the given ids", async () => {
    const chosen = await makeReadyItem();
    const other = await makeReadyItem();
    const grouped = await makeItemWithPhotos(1);

    const res = await postReadyPOST(post("/api/items/post-ready", { ids: [chosen.itemId, grouped.itemId] }));

    const body = await res.json();
    expect(body.queued).toBe(1);
    expect(body.skipped).toEqual([{ id: grouped.itemId, issues: ["This item is grouped; it can't be posted."] }]);
    expect((await getItemRow(chosen.itemId))!.stage).toBe("posting");
    expect((await getItemRow(other.itemId))!.stage).toBe("ready");
  });

  it("posting the same ready item via post-ready twice only queues one job", async () => {
    const { itemId } = await makeReadyItem();

    const first = await postReadyPOST(post("/api/items/post-ready", { ids: [itemId] }));
    expect((await first.json()).queued).toBe(1);

    const second = await postReadyPOST(post("/api/items/post-ready", { ids: [itemId] }));
    const body = await second.json();
    expect(body.queued).toBe(0);
    expect(body.skipped).toEqual([{ id: itemId, issues: ["This item is busy. Wait for the current step to finish."] }]);

    const queued = (await jobsFor(itemId, "post_item")).filter((j) => j.state === "queued");
    expect(queued).toHaveLength(1);
  });

  it("duplicate ids in one post-ready call only queue one job for that item", async () => {
    const { itemId } = await makeReadyItem();

    const res = await postReadyPOST(post("/api/items/post-ready", { ids: [itemId, itemId] }));

    const body = await res.json();
    expect(body.queued).toBe(1);
    expect(body.skipped).toEqual([{ id: itemId, issues: ["This item is busy. Wait for the current step to finish."] }]);
    const queued = (await jobsFor(itemId, "post_item")).filter((j) => j.state === "queued");
    expect(queued).toHaveLength(1);
  });

  it("rejects a malformed post-ready body", async () => {
    const res = await postReadyPOST(post("/api/items/post-ready", { ids: "all" }));
    expect(res.status).toBe(400);
  });

  it("cannot post ready items via a cross-site form or invalid JSON", async () => {
    const { itemId } = await makeReadyItem();
    for (const [headers, body, expected] of [
      [{ origin: "https://attacker.test", "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site" }, "submit=yes", 403],
      [{ "content-type": "application/x-www-form-urlencoded" }, "submit=yes", 415],
      [{ "content-type": "application/json" }, "{broken", 400],
      [{ "content-type": "application/json" }, "", 400],
    ] as const) {
      const response = await postReadyPOST(new NextRequest("https://lister.test/api/items/post-ready", {
        method: "POST", headers, body,
      }));
      expect(response.status).toBe(expected);
      expect((await getItemRow(itemId))!.stage).toBe("ready");
      expect(await jobsFor(itemId, "post_item")).toHaveLength(0);
    }
  });

  it("retries a failed post", async () => {
    ebay.state.reject = "Offer rejected; review the draft: The item category is invalid.";
    const { itemId } = await makeReadyItem();
    await postPOST(post(`/api/items/${itemId}/post`), params(itemId));
    for (const n of [1, 2, 3]) await drainQueue({ now: later(n * HOUR) });
    expect((await getItemRow(itemId))!.stage).toBe("post_error");

    ebay.state.reject = null;
    const res = await retryPOST(post(`/api/items/${itemId}/retry`), params(itemId));

    expect(res.status).toBe(200);
    const row = (await getItemRow(itemId))!;
    expect(row.stage).toBe("posting");
    expect(row.error).toBeNull();
    const queued = (await jobsFor(itemId, "post_item")).filter((j) => j.state === "queued");
    expect(queued).toHaveLength(1);
    await drainQueue({ now: later(4 * HOUR) });
    expect((await getItemRow(itemId))!.stage).toBe("posted");
    expect(ebay.state.listingsCreated).toBe(1);
  });
});
