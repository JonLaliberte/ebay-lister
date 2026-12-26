import { describe, expect, it } from "vitest";
import {
  EMPTY_STATE,
  FAST_POLL_MS,
  SLOW_POLL_MS,
  mergeState,
  pollDelay,
} from "@/lib/use-server-state";
import type { ItemView, PhotoView, ServerState, UploadView } from "@/lib/types";

const item = (id: string, over: Partial<ItemView> = {}): ItemView => ({
  id,
  sku: `Personal-${id}`,
  name: id,
  photoIds: [],
  status: "idle",
  stage: "grouped",
  uploadId: "u1",
  locationNote: "",
  revision: 0,
  updatedAt: "2026-09-26T10:00:00.000Z",
  ...over,
});
const photo = (id: string, over: Partial<PhotoView> = {}): PhotoView => ({
  id,
  uploadId: "u1",
  itemId: null,
  position: 0,
  mediaType: "image/jpeg",
  analysisSelected: true,
  previewUrl: `/api/photos/${id}/preview`,
  processed: true,
  ...over,
});
const upload = (id: string, over: Partial<UploadView> = {}): UploadView => ({
  id,
  state: "sorted",
  photoCount: 1,
  createdAt: "2026-09-26T09:00:00.000Z",
  updatedAt: "2026-09-26T09:30:00.000Z",
  ...over,
});
const reply = (over: Partial<ServerState> = {}): ServerState => ({
  now: "2026-09-26T10:00:05.000Z",
  items: [],
  photos: [],
  uploads: [],
  deletedItemIds: [],
  removedPhotoIds: [],
  reviewsEnabled: true,
  pausedReason: null,
  activeJobs: 0,
  ...over,
});

describe("mergeState", () => {
  it("loads a full reply into maps keyed by id and keeps the server time", () => {
    const state = mergeState(
      EMPTY_STATE,
      reply({ items: [item("a")], photos: [photo("p")], uploads: [upload("u1")] }),
    );
    expect(state.since).toBe("2026-09-26T10:00:05.000Z");
    expect(Object.keys(state.items)).toEqual(["a"]);
    expect(Object.keys(state.photos)).toEqual(["p"]);
    expect(Object.keys(state.uploads)).toEqual(["u1"]);
  });

  it("replaces changed rows and keeps the rest", () => {
    const first = mergeState(EMPTY_STATE, reply({ items: [item("a"), item("b")] }));
    const second = mergeState(
      first,
      reply({
        now: "2026-09-26T10:00:10.000Z",
        items: [item("b", { name: "Renamed", updatedAt: "2026-09-26T10:00:08.000Z" })],
      }),
    );
    expect(second.items.a).toBe(first.items.a);
    expect(second.items.b.name).toBe("Renamed");
    expect(second.since).toBe("2026-09-26T10:00:10.000Z");
  });

  it("drops deleted items, even when the same reply lists them", () => {
    const first = mergeState(EMPTY_STATE, reply({ items: [item("a"), item("b")] }));
    const second = mergeState(
      first,
      reply({ items: [item("b")], deletedItemIds: ["a", "b"] }),
    );
    expect(second.items).toEqual({});
  });

  it("drops removed photos, even when the same reply lists them", () => {
    const first = mergeState(EMPTY_STATE, reply({ photos: [photo("p"), photo("q")] }));
    const second = mergeState(
      first,
      reply({ photos: [photo("p")], removedPhotoIds: ["p"] }),
    );
    expect(Object.keys(second.photos)).toEqual(["q"]);
  });

  it("gives the same result when overlapping replies repeat rows", () => {
    const next = reply({ items: [item("a")], photos: [photo("p")], uploads: [upload("u1")] });
    const once = mergeState(EMPTY_STATE, next);
    const twice = mergeState(once, next);
    expect(twice).toEqual(once);
  });

  it("keeps a newer row when a reply carries an older copy", () => {
    const first = mergeState(
      EMPTY_STATE,
      reply({
        items: [item("a", { name: "New", updatedAt: "2026-09-26T10:00:09.000Z" })],
        uploads: [upload("u1", { state: "sorted", updatedAt: "2026-09-26T10:00:09.000Z" })],
      }),
    );
    const second = mergeState(
      first,
      reply({
        items: [item("a", { name: "Old", updatedAt: "2026-09-26T10:00:01.000Z" })],
        uploads: [upload("u1", { state: "sorting", updatedAt: "2026-09-26T10:00:01.000Z" })],
      }),
    );
    expect(second.items.a.name).toBe("New");
    expect(second.uploads.u1.state).toBe("sorted");
  });

  it("takes pausedReason and activeJobs from the latest reply", () => {
    const first = mergeState(EMPTY_STATE, reply({ pausedReason: "OpenAI key rejected", activeJobs: 4 }));
    expect(first.pausedReason).toBe("OpenAI key rejected");
    expect(first.activeJobs).toBe(4);
    const second = mergeState(first, reply());
    expect(second.pausedReason).toBeNull();
    expect(second.activeJobs).toBe(0);
  });

  it("does not change the previous state", () => {
    const first = mergeState(EMPTY_STATE, reply({ items: [item("a")] }));
    mergeState(first, reply({ deletedItemIds: ["a"] }));
    expect(Object.keys(first.items)).toEqual(["a"]);
    expect(EMPTY_STATE.items).toEqual({});
  });
});

describe("pollDelay", () => {
  it("polls every 3 s while jobs are queued or running", () => {
    expect(pollDelay({ activeJobs: 1, uploads: {} })).toBe(FAST_POLL_MS);
  });

  it("polls every 3 s while an upload is uploading or sorting", () => {
    expect(pollDelay({ activeJobs: 0, uploads: { u: upload("u", { state: "uploading" }) } })).toBe(FAST_POLL_MS);
    expect(pollDelay({ activeJobs: 0, uploads: { u: upload("u", { state: "sorting" }) } })).toBe(FAST_POLL_MS);
  });

  it("polls every 30 s when nothing is happening", () => {
    expect(pollDelay({ activeJobs: 0, uploads: { u: upload("u") } })).toBe(SLOW_POLL_MS);
    expect(FAST_POLL_MS).toBe(3_000);
    expect(SLOW_POLL_MS).toBe(30_000);
  });
});
