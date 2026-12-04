import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { getDb } from "@/lib/server/db";
import { jobs, photos } from "@/lib/server/schema";
import { createItem } from "@/lib/server/items";
import {
  addUploadPhoto,
  createUpload,
  MAX_PHOTO_BYTES,
} from "@/lib/server/uploads";
import type { UploadView } from "@/lib/types";
import { POST as createUploadRoute } from "@/app/api/uploads/route";
import { PUT as putPhoto } from "@/app/api/uploads/[id]/photos/[photoId]/route";
import { POST as completeRoute } from "@/app/api/uploads/[id]/complete/route";
import { POST as confirmAllRoute } from "@/app/api/uploads/[id]/confirm-all/route";

const PHOTO_A = "00000000-0000-4000-8000-00000000000a";
const PHOTO_B = "00000000-0000-4000-8000-00000000000b";
const bytes = (s: string) => new Uint8Array(Buffer.from(s));

function post(url: string): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method: "POST",
    headers: {
      "x-forwarded-for": `10.2.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`,
    },
  });
}

function put(
  uploadId: string,
  photoId: string,
  body: Uint8Array<ArrayBuffer>,
  type = "image/jpeg",
) {
  return putPhoto(
    new NextRequest(
      `http://localhost/api/uploads/${uploadId}/photos/${photoId}`,
      {
        method: "PUT",
        headers: { "content-type": type },
        body,
      },
    ),
    { params: Promise.resolve({ id: uploadId, photoId }) },
  );
}

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

describe.skipIf(!hasTestDb)("upload routes", () => {
  useTestDatabase();
  beforeAll(() => {
    process.env.DATA_DIR = fs.mkdtempSync(
      path.join(os.tmpdir(), "lister-uploads-api-"),
    );
  });
  beforeEach(resetTables);

  it("POST /api/uploads with an itemId starts an upload for that item", async () => {
    const postFor = (itemId: string) =>
      createUploadRoute(
        new NextRequest("http://localhost/api/uploads", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": `10.3.${Math.floor(Math.random() * 250)}.1`,
          },
          body: JSON.stringify({ itemId }),
        }),
      );
    const itemId = await createItem({ uploadId: null, name: "mug", photoIds: [] });
    const created = await postFor(itemId);
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({ state: "uploading", itemId });
    expect((await postFor("no-such-item")).status).toBe(404);
  });

  it("POST /api/uploads → PUT photos → complete; PUT after complete is 409", async () => {
    const created = await createUploadRoute(post("/api/uploads"));
    expect(created.status).toBe(200);
    const upload = (await created.json()) as UploadView;
    expect(upload).toMatchObject({ state: "uploading", photoCount: 0 });

    const first = await put(upload.id, PHOTO_A, bytes("jpeg"));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true });
    // Network blip: the browser sends the same photo again.
    expect((await put(upload.id, PHOTO_A, bytes("jpeg"))).status).toBe(200);
    expect(
      await getDb().select().from(photos).where(eq(photos.uploadId, upload.id)),
    ).toHaveLength(1);

    const done = await completeRoute(
      post(`/api/uploads/${upload.id}/complete`),
      ctx(upload.id),
    );
    expect(done.status).toBe(200);
    expect(
      await getDb().select().from(jobs).where(eq(jobs.kind, "sort_upload")),
    ).toHaveLength(1);

    const late = await put(upload.id, PHOTO_B, bytes("jpeg"));
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ code: "CLOSED" });
  });

  it("maps unknown uploads to 404, bad photo ids to 400 and oversized bodies to 413", async () => {
    expect((await put("nope", PHOTO_A, bytes("x"))).status).toBe(404);
    const { id } = await createUpload();
    expect((await put(id, "a.b", bytes("x"))).status).toBe(400);
    expect((await put(id, PHOTO_A, new Uint8Array(0))).status).toBe(400);
    const huge = await putPhoto(
      new NextRequest(`http://localhost/api/uploads/${id}/photos/${PHOTO_A}`, {
        method: "PUT",
        headers: {
          "content-type": "image/jpeg",
          "content-length": String(61 * 1024 * 1024),
        },
        body: bytes("x"),
      }),
      { params: Promise.resolve({ id, photoId: PHOTO_A }) },
    );
    expect(huge.status).toBe(413);
    expect(
      (await completeRoute(post("/api/uploads/nope/complete"), ctx("nope")))
        .status,
    ).toBe(404);
  });

  it("aborts a streamed body over the limit with no content-length header (413)", async () => {
    const { id } = await createUpload();
    // No content-length header, so the fast path can't catch this — the
    // route must watch the running total as the stream is read.
    let step = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (step === 0) {
          controller.enqueue(new Uint8Array(MAX_PHOTO_BYTES - 1024));
          step++;
        } else if (step === 1) {
          controller.enqueue(new Uint8Array(2048)); // pushes it over the limit
          step++;
        } else {
          controller.close();
        }
      },
    });
    const req = new NextRequest(
      `http://localhost/api/uploads/${id}/photos/${PHOTO_A}`,
      {
        method: "PUT",
        headers: { "content-type": "image/jpeg" },
        body: stream,
        duplex: "half",
      },
    );

    const res = await putPhoto(req, {
      params: Promise.resolve({ id, photoId: PHOTO_A }),
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "TOO_LARGE" });
    // Nothing was attached — the oversized body was rejected, not stored.
    expect(
      await getDb().select().from(photos).where(eq(photos.uploadId, id)),
    ).toHaveLength(0);
  });

  it("POST /api/uploads/:id/confirm-all confirms grouped items with photos", async () => {
    const { id } = await createUpload();
    await addUploadPhoto(id, PHOTO_A, bytes("x"), "image/jpeg");
    await addUploadPhoto(id, PHOTO_B, bytes("x"), "image/jpeg");
    await createItem({ uploadId: id, name: "a", photoIds: [PHOTO_A] });
    await createItem({ uploadId: id, name: "b", photoIds: [PHOTO_B] });
    await createItem({ uploadId: id, name: "empty", photoIds: [] });

    const res = await confirmAllRoute(
      post(`/api/uploads/${id}/confirm-all`),
      ctx(id),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, confirmed: 2 });
    expect(
      await getDb().select().from(jobs).where(eq(jobs.kind, "write_item")),
    ).toHaveLength(2);

    expect(
      (
        await confirmAllRoute(
          post("/api/uploads/nope/confirm-all"),
          ctx("nope"),
        )
      ).status,
    ).toBe(404);
  });
});
