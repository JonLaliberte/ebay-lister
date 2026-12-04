import crypto from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { eq } from "drizzle-orm";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ItemView, ServerState, UploadView } from "@/lib/types";
import { hasTestDb, useTestDatabase } from "./helpers/db";

// Upload → sort → confirm → write → prepare → comps → post, through the real
// route handlers, job handlers and queue, with OpenAI and eBay replaced by
// lib/server/fake-providers.ts.

const SHIPPING = {
  fulfillmentPolicyId: "ship-1",
  paymentPolicyId: "pay-1",
  returnPolicyId: "ret-1",
  locationKey: "home",
};

const BASE = "http://localhost:3000";

function request(method: string, pathname: string, body?: Uint8Array<ArrayBuffer> | string, contentType?: string): NextRequest {
  return new NextRequest(BASE + pathname, {
    method,
    body,
    headers: contentType ? { "content-type": contentType } : undefined,
  });
}

const jsonRequest = (method: string, pathname: string, data: unknown) =>
  request(method, pathname, JSON.stringify(data), "application/json");

const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) });

async function jpeg(seed: number): Promise<Uint8Array<ArrayBuffer>> {
  const buf = await sharp({
    create: { width: 640, height: 480, channels: 3, background: { r: (seed * 67) % 256, g: 90, b: 160 } },
  })
    .jpeg()
    .toBuffer();
  return new Uint8Array(buf);
}

function itemsOf(state: ServerState, uploadId: string): ItemView[] {
  return state.items.filter((i) => i.uploadId === uploadId).sort((a, b) => a.name.localeCompare(b.name));
}

async function readState(): Promise<ServerState> {
  return (await import("@/lib/server/views")).readState();
}

async function drain(opts?: { now?: () => Date }): Promise<number> {
  return (await import("@/lib/server/worker")).drainQueue(opts);
}

// Creates an upload, PUTs `count` generated JPEGs and completes it, the same
// requests the browser makes.
async function uploadPhotos(count: number): Promise<{ uploadId: string; photoIds: string[] }> {
  const { POST: createUpload } = await import("@/app/api/uploads/route");
  const { PUT: putPhoto } = await import("@/app/api/uploads/[id]/photos/[photoId]/route");
  const { POST: complete } = await import("@/app/api/uploads/[id]/complete/route");

  const created = await createUpload(request("POST", "/api/uploads"));
  expect(created.status).toBe(200);
  const upload = (await created.json()) as UploadView;

  const photoIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const photoId = crypto.randomUUID();
    const res = await putPhoto(
      request("PUT", `/api/uploads/${upload.id}/photos/${photoId}`, await jpeg(i), "image/jpeg"),
      ctx({ id: upload.id, photoId }),
    );
    expect(res.status).toBe(200);
    photoIds.push(photoId);
  }

  const done = await complete(request("POST", `/api/uploads/${upload.id}/complete`), ctx({ id: upload.id }));
  expect(done.status).toBe(200);
  return { uploadId: upload.id, photoIds };
}

async function confirmAll(uploadId: string) {
  const { POST } = await import("@/app/api/uploads/[id]/confirm-all/route");
  const res = await POST(request("POST", `/api/uploads/${uploadId}/confirm-all`), ctx({ id: uploadId }));
  expect(res.status).toBe(200);
  return res.json();
}

describe.skipIf(!hasTestDb)("pipeline end to end with fake providers", () => {
  useTestDatabase();
  let dataDir: string;

  beforeAll(async () => {
    dataDir = mkdtempSync(path.join(tmpdir(), "lister-pipeline-"));
    process.env.DATA_DIR = dataDir;
    process.env.SESSION_SECRET = "pipeline-test-session-secret-0123456789abcdef";
    const { setProvidersForTest } = await import("@/lib/server/providers");
    const { fakeProviders } = await import("@/lib/server/fake-providers");
    setProvidersForTest(fakeProviders);
    const { registerAllHandlers } = await import("@/lib/server/jobs");
    registerAllHandlers();
  });

  afterAll(async () => {
    const { setProvidersForTest } = await import("@/lib/server/providers");
    setProvidersForTest(null);
    rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    (await import("@/lib/server/fake-providers")).resetFakeProviders();
  });

  it("takes four photos from upload to two posted listings", async () => {
    const { uploadId, photoIds } = await uploadPhotos(4);

    // sort_upload: copies made, photos grouped two per item.
    expect(await drain()).toBeGreaterThanOrEqual(1);
    let state = await readState();
    expect(state.uploads.find((u) => u.id === uploadId)?.state).toBe("sorted");
    let items = itemsOf(state, uploadId);
    expect(items.map((i) => [i.name, i.stage])).toEqual([
      ["item-1", "grouped"],
      ["item-2", "grouped"],
    ]);
    expect(items.map((i) => i.sku).sort()).toEqual(["Personal-0001", "Personal-0002"]);
    expect(items.map((i) => i.photoIds.length)).toEqual([2, 2]);
    expect(items.flatMap((i) => i.photoIds).sort()).toEqual([...photoIds].sort());
    const { hasVariant } = await import("@/lib/server/photo-store");
    for (const id of photoIds)
      for (const variant of ["preview", "analysis", "upload"] as const)
        expect(await hasVariant(id, variant)).toBe(true);

    // Gate 1: confirm groupings → write, prepare, comps.
    expect(await confirmAll(uploadId)).toEqual({ ok: true, confirmed: 2 });
    expect(await drain()).toBeGreaterThanOrEqual(6);
    items = itemsOf(await readState(), uploadId);
    for (const item of items) {
      expect(item.stage).toBe("ready");
      expect(item.status).toBe("done");
      expect(item.listing?.title).toBe("Canon AE-1 35mm Film Camera Body");
      expect(item.listing?.category_id).toBe("625");
      expect(item.preparation?.categoryId).toBe("625");
      expect(item.preparationError).toBeFalsy();
      expect(item.compsStatus).toBe("ready");
      expect(item.comps?.median).toBe(40);
      expect(item.usage?.length).toBeGreaterThan(0);
    }

    // Gate 2: the owner picks shipping, then posts everything ready.
    const { PATCH: patchItem } = await import("@/app/api/items/[id]/route");
    for (const item of items) {
      const res = await patchItem(
        jsonRequest("PATCH", `/api/items/${item.id}`, {
          revision: item.revision,
          saveId: crypto.randomUUID(),
          changes: { shipping: SHIPPING },
        }),
        ctx({ id: item.id }),
      );
      expect(res.status).toBe(200);
    }
    const { POST: postReady } = await import("@/app/api/items/post-ready/route");
    const queued = await postReady(jsonRequest("POST", "/api/items/post-ready", {}));
    expect(await queued.json()).toEqual({ ok: true, queued: 2, skipped: [] });

    expect(await drain()).toBe(2);
    items = itemsOf(await readState(), uploadId);
    for (const item of items) {
      expect(item.stage).toBe("posted");
      expect(item.postStatus).toBe("posted");
      expect(item.listingId).toMatch(/^\d+$/);
      expect(item.imageUrls).toEqual([
        `https://i.ebayimg.com/fake/${item.sku}-1.jpg`,
        `https://i.ebayimg.com/fake/${item.sku}-2.jpg`,
      ]);
    }
    const { fakePublishCalls } = await import("@/lib/server/fake-providers");
    expect(fakePublishCalls.map((c) => c.input.sku).sort()).toEqual(items.map((i) => i.sku).sort());
    expect(fakePublishCalls.every((c) => c.result.success && c.input.shipping?.locationKey === "home")).toBe(true);
    expect(await drain()).toBe(0);
  });

  it("finishes a job whose worker died mid-run once its claim expires", async () => {
    const { claimNext, CLAIM_MS } = await import("@/lib/server/queue");
    const { getItemRow } = await import("@/lib/server/items");
    const { getDb } = await import("@/lib/server/db");
    const { jobs } = await import("@/lib/server/schema");

    const { uploadId } = await uploadPhotos(2);
    await drain();
    const [item] = itemsOf(await readState(), uploadId);
    expect(item.stage).toBe("grouped");
    expect(await confirmAll(uploadId)).toEqual({ ok: true, confirmed: 1 });

    // A worker claims the write job, then the container dies before it finishes.
    const claimed = await claimNext("write_item");
    expect(claimed?.subjectId).toBe(item.id);

    // While the claim is live nobody else runs it.
    expect(await drain()).toBe(0);
    expect((await getItemRow(item.id))?.stage).toBe("writing");

    // Once the claim has expired, the next pass reclaims it and the item finishes.
    const afterClaim = new Date(Date.now() + CLAIM_MS + 60_000);
    expect(await drain({ now: () => afterClaim })).toBeGreaterThanOrEqual(3);
    const row = await getItemRow(item.id);
    expect(row?.stage).toBe("ready");
    expect(row?.compsStatus).toBe("ready");
    // The reclaim counted the dead run as a failed attempt (queue.ts claimNext).
    const [job] = await getDb().select().from(jobs).where(eq(jobs.id, claimed!.id));
    expect(job.state).toBe("done");
    expect(job.attempts).toBe(1);
  });
});
