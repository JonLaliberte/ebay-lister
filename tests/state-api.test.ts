import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { getDb } from "@/lib/server/db";
import { jobs, photos } from "@/lib/server/schema";
import { putOriginal, putVariant } from "@/lib/server/photo-store";
import { applyStage, createItem, getItemRow } from "@/lib/server/items";
import { pausedReason } from "@/lib/server/queue";
import { setSetting } from "@/lib/server/settings";
import type { ItemView, ServerState } from "@/lib/types";
import { GET as getState } from "@/app/api/state/route";
import { POST as postItem } from "@/app/api/items/route";
import {
  DELETE as deleteItemRoute,
  PATCH as patchItem,
} from "@/app/api/items/[id]/route";
import { POST as confirmItem } from "@/app/api/items/[id]/confirm/route";
import { PATCH as patchPhoto } from "@/app/api/photos/[id]/route";
import { GET as getPhoto } from "@/app/api/photos/[id]/[variant]/route";
import {
  GET as getModels,
  PUT as putModels,
} from "@/app/api/settings/models/route";
import { POST as resume } from "@/app/api/queue/resume/route";

// Each request gets its own client IP so the rate limiter never trips.
function req(url: string, method = "GET", body?: unknown): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const ctx = <T extends Record<string, string>>(params: T) => ({
  params: Promise.resolve(params),
});

async function addPhoto(itemId: string | null = null): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date();
  await getDb().insert(photos).values({
    id,
    uploadId: "upload-1",
    itemId,
    mediaType: "image/heic",
    processedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

describe.skipIf(!hasTestDb)("state API routes", () => {
  useTestDatabase();
  beforeAll(() => {
    process.env.DATA_DIR = fs.mkdtempSync(
      path.join(os.tmpdir(), "lister-state-api-"),
    );
  });
  beforeEach(resetTables);

  it("GET /api/state returns the full state, then changes since", async () => {
    const id = await createItem({ uploadId: null, name: "mug", photoIds: [] });
    const res = await getState(req("/api/state"));
    expect(res.status).toBe(200);
    const state = (await res.json()) as ServerState;
    expect(state.items.map((i) => i.id)).toEqual([id]);

    const later = await getState(
      req(
        `/api/state?since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`,
      ),
    );
    expect(((await later.json()) as ServerState).items).toEqual([]);

    expect((await getState(req("/api/state?since=yesterday"))).status).toBe(
      400,
    );
  });

  it("POST /api/items creates an empty grouped item", async () => {
    const res = await postItem(req("/api/items", "POST", { name: "hat" }));
    expect(res.status).toBe(200);
    const view = (await res.json()) as ItemView;
    expect(view).toMatchObject({
      name: "hat",
      stage: "grouped",
      status: "idle",
      photoIds: [],
      revision: 0,
    });
    expect(view.sku).toMatch(/^Personal-/);
    expect(
      (await postItem(req("/api/items", "POST", { color: "red" }))).status,
    ).toBe(400);
  });

  it("PATCH /api/items/:id maps conflicts, busy items and bad input", async () => {
    const id = await createItem({ uploadId: null, name: "mug", photoIds: [] });
    const patch = (body: unknown) =>
      patchItem(req(`/api/items/${id}`, "PATCH", body), ctx({ id }));

    const ok = await patch({
      revision: 0,
      saveId: "s1",
      changes: { name: "blue mug" },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true, revision: 1 });

    const replay = await patch({
      revision: 0,
      saveId: "s1",
      changes: { name: "blue mug" },
    });
    expect(await replay.json()).toEqual({ ok: true, revision: 1 });

    const conflict = await patch({
      revision: 0,
      saveId: "s2",
      changes: { name: "x" },
    });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: "CONFLICT" });

    expect(
      (await patch({ revision: 1, saveId: "s3", changes: { name: "" } }))
        .status,
    ).toBe(400);
    expect(
      (await patch({ revision: 1, saveId: "s3", changes: { sku: "X" } }))
        .status,
    ).toBe(400);

    await applyStage(id, "confirm");
    const busy = await patch({
      revision: 1,
      saveId: "s4",
      changes: { name: "y" },
    });
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: "BUSY" });

    const missing = await patchItem(
      req("/api/items/nope", "PATCH", {
        revision: 0,
        saveId: "s",
        changes: {},
      }),
      ctx({ id: "nope" }),
    );
    expect(missing.status).toBe(404);
  });

  it("POST /api/items/:id/confirm queues write_item once", async () => {
    const id = await createItem({ uploadId: null, name: "mug", photoIds: [] });
    await addPhoto(id);
    const first = await confirmItem(
      req(`/api/items/${id}/confirm`, "POST"),
      ctx({ id }),
    );
    expect(first.status).toBe(200);
    expect((await getItemRow(id))?.stage).toBe("writing");
    expect(
      await getDb().select().from(jobs).where(eq(jobs.subjectId, id)),
    ).toHaveLength(1);

    const again = await confirmItem(
      req(`/api/items/${id}/confirm`, "POST"),
      ctx({ id }),
    );
    expect(again.status).toBe(409);
    const missing = await confirmItem(
      req("/api/items/nope/confirm", "POST"),
      ctx({ id: "nope" }),
    );
    expect(missing.status).toBe(404);
  });

  it("DELETE /api/items/:id deletes and 404s after", async () => {
    const id = await createItem({ uploadId: null, name: "mug", photoIds: [] });
    const res = await deleteItemRoute(
      req(`/api/items/${id}`, "DELETE"),
      ctx({ id }),
    );
    expect(res.status).toBe(200);
    const again = await deleteItemRoute(
      req(`/api/items/${id}`, "DELETE"),
      ctx({ id }),
    );
    expect(again.status).toBe(404);
  });

  it("PATCH /api/photos/:id moves, reorders, selects and removes", async () => {
    const id = await createItem({ uploadId: null, name: "mug", photoIds: [] });
    const a = await addPhoto();
    const b = await addPhoto();
    const patch = (photoId: string, body: unknown) =>
      patchPhoto(
        req(`/api/photos/${photoId}`, "PATCH", body),
        ctx({ id: photoId }),
      );

    expect((await patch(a, { itemId: id })).status).toBe(200);
    expect((await patch(b, { itemId: id, position: 0 })).status).toBe(200);
    expect((await patch(a, { position: 0 })).status).toBe(200);
    const state = (await (
      await getState(req("/api/state"))
    ).json()) as ServerState;
    expect(state.items[0].photoIds).toEqual([a, b]);

    expect((await patch(b, { analysisSelected: false })).status).toBe(200);
    expect((await patch(b, { removed: true })).status).toBe(200);
    expect((await patch("nope", { itemId: null })).status).toBe(404);
    expect((await patch(a, { itemId: "missing-item" })).status).toBe(404);
    expect((await patch(a, { color: "red" })).status).toBe(400);
  });

  it("GET /api/photos/:id/:variant serves files with cache headers", async () => {
    const id = await addPhoto();
    const ask = (variant: string, photoId = id) =>
      getPhoto(
        req(`/api/photos/${photoId}/${variant}`),
        ctx({ id: photoId, variant }),
      );

    expect((await ask("preview")).status).toBe(404); // not processed onto disk yet
    await putVariant(id, "preview", Buffer.from("preview-bytes"));
    await putOriginal(id, new Uint8Array(Buffer.from("original-bytes")));

    const preview = await ask("preview");
    expect(preview.status).toBe(200);
    expect(preview.headers.get("content-type")).toBe("image/jpeg");
    expect(preview.headers.get("cache-control")).toBe(
      "private, max-age=31536000, immutable",
    );
    expect(Buffer.from(await preview.arrayBuffer()).toString()).toBe(
      "preview-bytes",
    );

    const original = await ask("original");
    expect(original.headers.get("content-type")).toBe("image/heic");
    expect(Buffer.from(await original.arrayBuffer()).toString()).toBe(
      "original-bytes",
    );

    expect((await ask("thumbnail")).status).toBe(404);
    expect((await ask("preview", "../etc")).status).toBe(404);
    await getDb()
      .update(photos)
      .set({ removedAt: new Date() })
      .where(eq(photos.id, id));
    expect((await ask("preview")).status).toBe(404);
  });

  it("GET/PUT /api/settings/models saves allowed models only", async () => {
    expect(await (await getModels(req("/api/settings/models"))).json()).toEqual(
      { ok: true },
    );
    const saved = await putModels(
      req("/api/settings/models", "PUT", {
        sortModel: "gpt-6-luna",
        analysisModel: "gpt-6-sol",
      }),
    );
    expect(saved.status).toBe(200);
    expect(await (await getModels(req("/api/settings/models"))).json()).toEqual(
      {
        ok: true,
        sortModel: "gpt-6-luna",
        analysisModel: "gpt-6-sol",
      },
    );
    const bad = await putModels(
      req("/api/settings/models", "PUT", { sortModel: "gpt-9000" }),
    );
    expect(bad.status).toBe(400);
    const cleared = await putModels(
      req("/api/settings/models", "PUT", { sortModel: null }),
    );
    expect(await cleared.json()).toEqual({
      ok: true,
      analysisModel: "gpt-6-sol",
    });
  });

  it("POST /api/queue/resume clears the pause", async () => {
    await setSetting("queue_paused_reason", "OpenAI key rejected");
    const res = await resume(req("/api/queue/resume", "POST"));
    expect(res.status).toBe(200);
    expect(await pausedReason()).toBeNull();
  });
});
