import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUSY_MESSAGE,
  CONFLICT_MESSAGE,
  ItemSaver,
  applyChanges,
  type SaveBody,
  type SaveResult,
} from "@/lib/item-saver";
import type { ItemView } from "@/lib/types";
import type { ItemChanges } from "@/lib/server/items";

const item = (over: Partial<ItemView> = {}): ItemView => ({
  id: "a",
  sku: "Personal-0001",
  name: "Coat",
  photoIds: ["p1"],
  status: "idle",
  stage: "grouped",
  uploadId: "u1",
  locationNote: "",
  revision: 3,
  updatedAt: "2026-09-26T10:00:00.000Z",
  ...over,
});

function setup(replies: (SaveResult | Error)[] = [], retryMs = 100) {
  const revisions: Record<string, number> = { a: 3 };
  const sent: SaveBody[] = [];
  const problems: string[] = [];
  const refresh = vi.fn();
  let n = 0;
  const saver = new ItemSaver({
    send: async (_id, body) => {
      sent.push(body);
      const reply = replies.shift() ?? { ok: true, revision: body.revision + 1 };
      if (reply instanceof Error) throw reply;
      return reply;
    },
    revisionOf: (id) => revisions[id],
    onChange: () => {},
    onProblem: (_id, message) => problems.push(message),
    refresh,
    newId: () => `save-${++n}`,
    delayMs: 500,
    retryMs,
  });
  return { saver, sent, problems, refresh, revisions };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("ItemSaver", () => {
  it("does not adopt a polled revision while a listing edit is debouncing", async () => {
    const { saver, sent, revisions, problems } = setup([{ ok: false, code: "CONFLICT" }]);
    saver.edit("a", { listing: { title: "My title", description: "Old description" } });
    revisions.a = 4; // another device corrected the description
    expect(await saver.flush("a")).toBe(false);
    expect(sent[0].revision).toBe(3);
    expect(problems).toEqual([CONFLICT_MESSAGE]);
  });

  it("keeps the payload revision and saveId when polling advances during a network retry", async () => {
    const { saver, sent, revisions } = setup([new Error("offline"), { ok: false, code: "CONFLICT" }]);
    saver.edit("a", { name: "Mine" });
    const flushed = saver.flush("a");
    await vi.advanceTimersByTimeAsync(1);
    revisions.a = 4;
    await vi.advanceTimersByTimeAsync(100);
    expect(await flushed).toBe(false);
    expect(sent.map((b) => [b.revision, b.saveId])).toEqual([[3, "save-1"], [3, "save-1"]]);
  });

  it("advances queued edits only through its own in-flight acknowledgement", async () => {
    let revision = 3;
    let answer!: (result: SaveResult) => void;
    const bodies: SaveBody[] = [];
    const saver = new ItemSaver({
      revisionOf: () => revision, onChange() {}, onProblem() {}, refresh() {},
      send: async (_id, body) => {
        bodies.push(body);
        return bodies.length === 1 ? new Promise<SaveResult>((resolve) => { answer = resolve; })
          : { ok: false, code: "CONFLICT" };
      },
    });
    saver.edit("a", { name: "First" });
    const flushed = saver.flush("a");
    revision = 5; // another device saved after our first save (revision 4)
    saver.edit("a", { name: "Second" });
    answer({ ok: true, revision: 4 });
    expect(await flushed).toBe(false);
    expect(bodies.map((b) => b.revision)).toEqual([3, 4]);
  });

  it("debounces edits into one PATCH carrying the current revision", async () => {
    const { saver, sent } = setup();
    saver.edit("a", { name: "Wool coat" });
    saver.edit("a", { locationNote: "Bin 4" });
    await vi.advanceTimersByTimeAsync(499);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([
      { revision: 3, saveId: "save-1", changes: { name: "Wool coat", locationNote: "Bin 4" } },
    ]);
  });

  it("shows local edits until polling returns the saved revision", async () => {
    const { saver, revisions } = setup();
    saver.edit("a", { name: "Wool coat" });
    expect(saver.overlay(item()).name).toBe("Wool coat");
    await saver.flush("a");
    // Saved as revision 4 while polling still reports 3.
    expect(saver.overlay(item()).name).toBe("Wool coat");
    revisions.a = 4;
    saver.prune();
    expect(saver.overlay(item({ revision: 4, name: "Server copy" })).name).toBe("Server copy");
  });

  it("sends the next save with the revision its previous save produced", async () => {
    const { saver, sent } = setup();
    saver.edit("a", { name: "One" });
    await saver.flush("a");
    saver.edit("a", { name: "Two" });
    await saver.flush("a");
    expect(sent.map((b) => b.revision)).toEqual([3, 4]);
  });

  it("drops unsaved edits and reloads on a revision conflict", async () => {
    const { saver, problems, refresh } = setup([{ ok: false, code: "CONFLICT" }]);
    saver.edit("a", { name: "Mine" });
    await saver.flush("a");
    expect(problems).toEqual([CONFLICT_MESSAGE]);
    expect(refresh).toHaveBeenCalled();
    expect(saver.overlay(item()).name).toBe("Coat");
  });

  // Shipping defaults the page saves on its own: if another device changed
  // the item first, the default is simply dropped, with no notice — the
  // owner never made that change.
  it("silently drops an automatic save that hits a conflict", async () => {
    const { saver, problems, refresh } = setup([{ ok: false, code: "CONFLICT" }]);
    saver.edit("a", { shipping: { weightOz: 16 } }, { auto: true });
    expect(await saver.flush("a")).toBe(true);
    expect(problems).toEqual([]);
    expect(refresh).toHaveBeenCalled();
    expect(saver.overlay(item()).shipping).toBeUndefined();
    expect(saver.pending()).toBe(false);
  });

  it("keeps the owner's edits made while a conflicting automatic save was in flight", async () => {
    const sent: SaveBody[] = [];
    const problems: string[] = [];
    let polled = item({ revision: 5 });
    let server = item({ revision: 6, shipping: { weightOz: 32 } });
    let answer!: (r: SaveResult) => void;
    let finishRefresh!: () => void;
    const saver = new ItemSaver({
      send: async (_id, body) => {
        sent.push(body);
        if (sent.length === 1) return new Promise<SaveResult>((resolve) => (answer = resolve));
        // Match the real server: stale revisions are ALWAYS refused.
        if (body.revision !== server.revision) return { ok: false, code: "CONFLICT" };
        server = { ...server, ...body.changes, revision: server.revision + 1 };
        return { ok: true, revision: server.revision };
      },
      revisionOf: () => polled.revision,
      itemOf: () => polled,
      onChange: () => {},
      onProblem: (_id, message) => problems.push(message),
      refresh: () => new Promise<void>((resolve) => {
        finishRefresh = () => { polled = server; resolve(); };
      }),
      newId: () => `save-${sent.length + 1}`,
      delayMs: 500,
    });
    saver.edit("a", { shipping: { weightOz: 16 } }, { auto: true });
    await vi.advanceTimersByTimeAsync(500);
    saver.edit("a", { name: "Wool coat" });
    answer({ ok: false, code: "CONFLICT" });
    const flushed = saver.flush("a");
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(1); // do not send queued edits before refresh finishes
    saver.edit("a", { locationNote: "Bin 4" }); // editing remains usable during refresh
    await vi.advanceTimersByTimeAsync(500); // even expiry of the debounce must wait
    expect(sent).toHaveLength(1);
    finishRefresh();
    expect(await flushed).toBe(true);
    expect(problems).toEqual([]);
    expect(sent.map((b) => b.revision)).toEqual([5, 6]);
    expect(sent.map((b) => b.changes)).toEqual([{ shipping: { weightOz: 16 } }, { name: "Wool coat", locationNote: "Bin 4" }]);
    expect(server).toMatchObject({ name: "Wool coat", locationNote: "Bin 4", shipping: { weightOz: 32 }, revision: 7 });
  });

  it.each<{
    label: string; edit: ItemChanges; remote: Partial<ItemView>; saved: boolean;
  }>([
    { label: "an unrelated remote shipping change", edit: { listing: { title: "My title", description: "Original" } }, remote: { shipping: { weightOz: 32 } }, saved: true },
    { label: "a remote change inside the full listing payload", edit: { listing: { title: "My title", description: "Original" } }, remote: { listing: { title: "Coat", description: "Corrected elsewhere" } }, saved: false },
    { label: "a remote change to the same name", edit: { name: "My name" }, remote: { name: "Other device's name" }, saved: false },
  ])("handles $label after an automatic-save conflict", async ({ edit, remote, saved }) => {
    let polled = item({ revision: 5, listing: { title: "Coat", description: "Original" } });
    let server = { ...polled, ...remote, revision: 6 };
    const sent: SaveBody[] = [];
    const problems: string[] = [];
    let answer!: (r: SaveResult) => void;
    const saver = new ItemSaver({
      revisionOf: () => polled.revision,
      itemOf: () => polled,
      refresh: async () => { polled = server; },
      onChange() {}, onProblem: (_id, message) => problems.push(message),
      send: async (_id, body) => {
        sent.push(body);
        if (sent.length === 1) return new Promise<SaveResult>((resolve) => { answer = resolve; });
        if (body.revision !== server.revision) return { ok: false, code: "CONFLICT" };
        server = { ...server, ...body.changes, revision: server.revision + 1 };
        return { ok: true, revision: server.revision };
      },
    });
    saver.edit("a", { shipping: { weightOz: 16 } }, { auto: true });
    const flushed = saver.flush("a");
    saver.edit("a", edit);
    answer({ ok: false, code: "CONFLICT" });
    expect(await flushed).toBe(saved);
    expect(sent.map((b) => b.revision)).toEqual([5, saved ? 6 : 5]);
    expect(server).toMatchObject(remote);
    if (saved) expect(server).toMatchObject(edit);
    expect(problems).toEqual(saved ? [] : [CONFLICT_MESSAGE]);
  });

  it("keeps an entry alive during refresh so later edits belong to the same save", async () => {
    let polled = item({ revision: 5 });
    const sent: SaveBody[] = [];
    let finishRefresh!: () => void;
    const saver = new ItemSaver({
      revisionOf: () => polled.revision, itemOf: () => polled,
      refresh: () => new Promise<void>((resolve) => {
        finishRefresh = () => { polled = item({ revision: 6 }); resolve(); };
      }),
      onChange() {}, onProblem() {},
      send: async (_id, body) => {
        sent.push(body);
        return body.revision === 6 ? { ok: true, revision: 7 } : { ok: false, code: "CONFLICT" };
      },
    });
    saver.edit("a", { shipping: { weightOz: 16 } }, { auto: true });
    const flushed = saver.flush("a");
    await vi.advanceTimersByTimeAsync(1);
    saver.prune(); // a poll/render while the automatic save is still refreshing
    saver.edit("a", { name: "Wool coat" });
    finishRefresh();
    expect(await flushed).toBe(true);
    expect(sent.map((b) => b.revision)).toEqual([5, 6]);
    expect(saver.pending()).toBe(false);
  });

  it("treats a save mixing automatic and owner changes as the owner's", async () => {
    const { saver, problems } = setup([{ ok: false, code: "CONFLICT" }]);
    saver.edit("a", { shipping: { weightOz: 16 } }, { auto: true });
    saver.edit("a", { name: "Mine" });
    expect(await saver.flush("a")).toBe(false);
    expect(problems).toEqual([CONFLICT_MESSAGE]);
    expect(saver.overlay(item()).name).toBe("Coat");
  });

  it("asks the owner to wait when the item is busy", async () => {
    const { saver, problems } = setup([{ ok: false, code: "BUSY" }]);
    saver.edit("a", { name: "Mine" });
    await saver.flush("a");
    expect(problems).toEqual([BUSY_MESSAGE]);
    expect(saver.overlay(item()).name).toBe("Coat");
  });

  it("keeps edits made while a refused save was in flight, and sends them", async () => {
    const sent: SaveBody[] = [];
    const problems: string[] = [];
    let answer: (r: SaveResult) => void = () => {};
    const saver = new ItemSaver({
      send: (_id, body) => {
        sent.push(body);
        if (sent.length === 1)
          return new Promise<SaveResult>((resolve) => (answer = resolve));
        return Promise.resolve({ ok: true, revision: body.revision + 1 });
      },
      revisionOf: () => 3,
      onChange: () => {},
      onProblem: (_id, message) => problems.push(message),
      refresh: () => {},
      newId: () => `save-${sent.length + 1}`,
      delayMs: 500,
    });
    saver.edit("a", { name: "" });
    await vi.advanceTimersByTimeAsync(500); // the blank name is on its way
    saver.edit("a", { name: "Wool coat" }); // typed meanwhile
    answer({ ok: false, code: "ERROR", message: "name: Too small" });
    // False: one of the saves it waited for was refused.
    expect(await saver.flush("a")).toBe(false);
    expect(problems).toEqual(["name: Too small"]);
    expect(sent.map((b) => b.changes)).toEqual([{ name: "" }, { name: "Wool coat" }]);
    expect(saver.overlay(item()).name).toBe("Wool coat");
  });

  it("drops only the refused changes when a save is refused", async () => {
    const { saver } = setup([{ ok: false, code: "ERROR", message: "Invalid." }]);
    saver.edit("a", { name: "" });
    expect(await saver.flush("a")).toBe(false);
    expect(saver.overlay(item()).name).toBe("Coat");
    expect(saver.pending()).toBe(false);
  });

  it("tells flush callers whether everything was saved", async () => {
    const ok = setup();
    ok.saver.edit("a", { name: "Saved" });
    expect(await ok.saver.flush("a")).toBe(true);
    expect(await ok.saver.flush("b")).toBe(true); // nothing pending

    const conflict = setup([{ ok: false, code: "CONFLICT" }]);
    conflict.saver.edit("a", { name: "Mine" });
    expect(await conflict.saver.flush("a")).toBe(false);

    const error = setup([{ ok: false, code: "ERROR", message: "Bad." }]);
    error.saver.edit("a", { name: "Mine" });
    expect(await error.saver.flushAll()).toBe(false);
  });

  it("drops one queued field and still sends the others", async () => {
    const { saver, sent } = setup();
    saver.edit("a", { name: "C" });
    saver.edit("a", { locationNote: "Bin 4" });
    saver.discard("a", "name");
    expect(saver.overlay(item()).name).toBe("Coat");
    await vi.advanceTimersByTimeAsync(500);
    expect(sent.map((b) => b.changes)).toEqual([{ locationNote: "Bin 4" }]);
  });

  it("sends nothing once the only queued field is dropped", async () => {
    const { saver, sent } = setup();
    saver.edit("a", { name: "C" });
    saver.discard("a", "name");
    expect(saver.pending()).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await saver.flush("a")).toBe(true);
    expect(sent).toEqual([]);
    expect(saver.overlay(item()).name).toBe("Coat");
  });

  it("resends a save lost to the network with the same saveId", async () => {
    vi.useRealTimers();
    const { saver, sent } = setup([new Error("offline")], 1);
    saver.edit("a", { name: "Mine" });
    await saver.flush("a");
    expect(sent.map((b) => b.saveId)).toEqual(["save-1", "save-1"]);
  });

  it("reports pending edits until they are sent", async () => {
    const { saver } = setup();
    expect(saver.pending()).toBe(false);
    saver.edit("a", { name: "Mine" });
    expect(saver.pending()).toBe(true);
    await saver.flush("a");
    expect(saver.pending()).toBe(false);
  });

  it("marks comps stale when the listing changes, and only then", () => {
    const withComps = item({
      compsStatus: "ready",
      comps: { ok: true, query: "coat", count: 3, confidence: 0.8, basis: "3 matches" },
    });
    const edited = applyChanges(withComps, {
      listing: { title: "Coat", description: "Warm." },
    });
    expect(edited.compsStatus).toBe("stale");
    expect(edited.comps).toEqual(withComps.comps);
    expect(applyChanges(withComps, { name: "Renamed" }).compsStatus).toBe("ready");
  });

  it("marks a price check in flight stale when the listing changes", () => {
    const edited = applyChanges(item({ compsStatus: "loading" }), {
      listing: { title: "Coat", description: "Warm." },
    });
    expect(edited.compsStatus).toBe("stale");
  });

  it("leaves the price check alone when there is nothing to go stale", () => {
    const listing = { title: "Coat", description: "Warm." };
    expect(applyChanges(item(), { listing }).compsStatus).toBeUndefined();
    expect(
      applyChanges(item({ compsStatus: "unavailable" }), { listing }).compsStatus,
    ).toBe("unavailable");
  });
});
