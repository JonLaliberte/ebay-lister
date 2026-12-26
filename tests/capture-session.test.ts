import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";
import { CaptureSession, MAX_SERVER_ERRORS } from "@/lib/capture-session";
import type { CaptureStore, SavedSession, SavedShot } from "@/lib/capture-store";
import { UploadPutError } from "@/lib/upload-client";

const photo = (name: string) => new File([name], name, { type: "image/jpeg" });
const offline = () => new UploadPutError("Network error while uploading.", true);

// The phone's storage: outlives a CaptureSession, as IndexedDB does a reload.
function memoryStore() {
  const sessions = new Map<string, SavedSession>();
  const shots = new Map<string, SavedShot>();
  const store: CaptureStore = {
    sessions: async () => [...sessions.values()],
    shots: async (id) => [...shots.values()].filter((s) => s.sessionId === id),
    saveSession: async (s) => void sessions.set(s.id, s),
    deleteSession: async (id) => void sessions.delete(id),
    saveShot: async (shot, s) => {
      sessions.set(s.id, s);
      shots.set(shot.photoId, shot);
    },
    deleteShots: async (ids) => ids.forEach((id) => shots.delete(id)),
  };
  return { store, shots, sessions };
}

function setup() {
  const phone = memoryStore();
  const calls: string[] = [];
  const net = {
    create: null as Error | null,
    itemGone: false,
    complete: null as Error | null,
    put: (_uploadId: string, _name: string, _signal: AbortSignal): Error | null | Promise<Error | null> => null,
    remove: (): Error | null => null,
  };
  let uploads = 0;
  let photos = 0;
  let sessions = 0;
  const locks = new Set<string>();
  const thumbs = { make: async (): Promise<string | undefined> => undefined };
  // Every tab open so far is closed (or reloaded).
  const closeTabs = () => locks.clear();
  // Each call is a tab over the same storage and server.
  const open = (store = phone.store, retryDelaysMs = [60_000]) =>
    new CaptureSession({
      store,
      claim: async (id) => !locks.has(id) && !!locks.add(id),
      release: (id) => void locks.delete(id),
      makeThumb: () => thumbs.make(),
      newSessionId: () => `s${++sessions}`,
      createUpload: async (itemId) => {
        if (net.create) throw net.create;
        if (itemId && net.itemGone) throw new ApiError("Item not found.", 404, {});
        calls.push(itemId ? `create for ${itemId}` : "create");
        return { id: `u${++uploads}` };
      },
      putPhoto: async (uploadId, shot, bytes, signal) => {
        const error = await net.put(uploadId, shot.name, signal);
        if (error) throw error;
        calls.push(`put ${uploadId} ${await bytes.text()}`);
      },
      removePhoto: async (uploadId, photoId) => {
        const error = net.remove();
        if (error) throw error;
        calls.push(`remove ${uploadId} ${photoId}`);
      },
      completeUpload: async (id) => {
        if (net.complete) throw net.complete;
        calls.push(`complete ${id}`);
      },
      newPhotoId: () => `p${++photos}`,
      retryDelaysMs,
    });
  return { phone, calls, net, open, closeTabs, thumbs };
}

const settled = () => new Promise((r) => setTimeout(r, 10));
const states = (s: CaptureSession) => s.getState().shots.map((x) => x.state);

describe("CaptureSession", () => {
  it("drops a waiting shot from storage without sending it after reload", async () => {
    const { calls, net, phone, open, closeTabs } = setup();
    net.create = new TypeError("Offline");
    const first = open();
    await first.add([photo("remove me"), photo("keep me")]);
    await settled();
    first.remove("p1");
    await settled();
    expect(phone.shots.has("p1")).toBe(false);
    net.create = null;
    closeTabs();
    const next = open();
    await next.restore();
    next.finish();
    await settled();
    expect(calls).toEqual(["create", "put u1 keep me", "complete u1"]);
  });

  it("aborts a sending shot and clears any server copy before Done", async () => {
    const { calls, net, phone, open } = setup();
    const aborted = vi.fn();
    net.put = (_id, name, signal) => name === "remove me"
      ? new Promise((resolve) => signal.addEventListener("abort", () => {
          aborted();
          resolve(offline());
        }))
      : null;
    const s = open();
    await s.add([photo("remove me"), photo("keep me")]);
    await vi.waitFor(() => expect(states(s)).toEqual(["sending", "waiting"]));
    s.remove("p1");
    s.finish();
    await settled();
    expect(aborted).toHaveBeenCalledOnce();
    expect(calls).toEqual(["create", "remove u1 p1", "put u1 keep me", "complete u1"]);
    expect(phone.shots.size).toBe(0);
  });

  it("retries removing a sent listing shot across a reload before completing", async () => {
    const { calls, net, phone, open, closeTabs } = setup();
    const first = open();
    await first.add([photo("a")], "item-1");
    await settled();
    net.remove = () => new TypeError("Offline");
    first.remove("p1");
    first.finish();
    await settled();
    expect(phone.shots.get("p1")).toMatchObject({ removing: true, bytes: null });
    expect(calls).toEqual(["create for item-1", "put u1 a"]);
    net.remove = () => null;
    closeTabs();
    await open().restore();
    await settled();
    expect(calls).toEqual(["create for item-1", "put u1 a", "remove u1 p1", "complete u1"]);
    expect(phone.shots.size).toBe(0);
  });

  it.each(["STAGE", "PHOTO_MOVED"])("reports a final %s removal refusal and continues through Done", async (code) => {
    const { calls, net, phone, open } = setup();
    const message = code === "STAGE"
      ? "Photos can't change on a posted item."
      : "That photo was moved to another listing.";
    const remove = vi.fn(() => new ApiError(message, 409, { code }));
    net.remove = remove;
    const s = open();
    await s.add([photo("already sent")], "item-1");
    await settled();
    s.remove("p1");
    await s.add([photo("keep sending")]);
    s.finish();
    await settled();
    expect(remove).toHaveBeenCalledOnce();
    expect(calls).toEqual(["create for item-1", "put u1 already sent", "put u1 keep sending", "complete u1"]);
    expect(s.getState()).toMatchObject({ open: false, retrying: "" });
    expect(s.getState().removalError).toContain(message);
    expect(phone.shots.size).toBe(0);
  });

  it("puts shots taken one at a time in one upload and completes it once, on Done", async () => {
    const { phone, calls, open } = setup();
    const s = open();
    for (const name of ["a", "b", "c"]) {
      await s.add([photo(name)]);
      await settled();
    }
    expect(calls).toEqual(["create", "put u1 a", "put u1 b", "put u1 c"]);
    s.finish();
    await settled();
    expect(calls.at(-1)).toBe("complete u1");
    expect(s.getState()).toMatchObject({ open: false, uploadId: null, shots: [] });
    expect(s.getState().notice).toMatch(/sorting them into items/);
    expect(phone.shots.size).toBe(0);
    expect(phone.sessions.size).toBe(0);
  });

  it("sends a listing's shots to that listing", async () => {
    const { calls, open } = setup();
    const s = open();
    await s.add([photo("a")], "item-1");
    s.finish();
    await settled();
    expect(calls).toEqual(["create for item-1", "put u1 a", "complete u1"]);
  });

  it("keeps shots while offline, even the first, and sends them in order later", async () => {
    const { calls, net, open } = setup();
    net.create = new TypeError("Failed to fetch");
    const s = open();
    await s.add([photo("a")]);
    await s.add([photo("b")]);
    s.finish(); // waits for the shots
    await settled();
    expect(states(s)).toEqual(["waiting", "waiting"]);
    expect(s.getState().retrying).toBe("Failed to fetch");
    net.create = null;
    s.wake();
    await settled();
    expect(calls).toEqual(["create", "put u1 a", "put u1 b", "complete u1"]);
  });

  it("retries by itself", async () => {
    const { calls, net, phone, open } = setup();
    let failures = 2;
    net.put = () => (failures-- > 0 ? offline() : null);
    const s = open(phone.store, [1]);
    await s.add([photo("a")]);
    await vi.waitFor(() => expect(states(s)).toEqual(["done"]));
    expect(calls).toEqual(["create", "put u1 a"]);
    expect(s.getState().retrying).toBe("");
  });

  it("resumes after a reload: same upload, unsent shots sent, more can be taken", async () => {
    const { calls, net, open, closeTabs } = setup();
    const first = open();
    await first.add([photo("a")], "item-1");
    await settled();
    net.put = offline;
    await first.add([photo("b")]);
    await settled();

    net.put = () => null;
    closeTabs();
    const s = open();
    await s.restore();
    expect(s.getState()).toMatchObject({ open: true, resumed: true, uploadId: "u1", itemId: "item-1" });
    await settled();
    expect(states(s)).toEqual(["done", "done"]);
    await s.add([photo("c")]);
    s.finish();
    await settled();
    expect(calls).toEqual(["create for item-1", "put u1 a", "put u1 b", "put u1 c", "complete u1"]);
  });

  it("finishes after a reload when Done was already tapped", async () => {
    const { calls, net, open, closeTabs } = setup();
    net.put = offline;
    const first = open();
    await first.add([photo("a")]);
    first.finish();
    await settled();
    net.put = () => null;
    closeTabs();
    const s = open();
    await s.restore();
    await settled();
    expect(calls).toEqual(["create", "put u1 a", "complete u1"]);
    expect(s.getState().open).toBe(false);
  });

  it("moves unsent shots to a new batch when the upload was finished elsewhere", async () => {
    const { calls, net, open } = setup();
    const s = open();
    await s.add([photo("a")]);
    await settled();
    net.put = (id) => (id === "u1" ? new UploadPutError("Closed.", false, 409, "CLOSED") : null);
    await s.add([photo("b")]);
    await settled();
    expect(calls).toEqual(["create", "put u1 a", "create", "put u2 b"]);
    expect(s.getState()).toMatchObject({ open: true, uploadId: "u2" });
    expect(s.getState().shots).toHaveLength(1);
    expect(s.getState().notice).toMatch(/new one/);
  });

  it("ends when everything was sent and the upload was finished elsewhere", async () => {
    const { phone, open } = setup();
    const s = open();
    await s.add([photo("a")]);
    await settled();
    s.closedOnServer("another");
    expect(s.getState().open).toBe(true);
    s.closedOnServer("u1");
    await settled();
    expect(s.getState().open).toBe(false);
    expect(phone.shots.size).toBe(0);
  });

  it("counts a shot as sent when it had already arrived in the closed batch", async () => {
    const { net, open } = setup();
    net.put = () => new UploadPutError("Taken.", false, 400, "PHOTO_CLAIMED");
    const s = open();
    await s.add([photo("a")]);
    await settled();
    expect(states(s)).toEqual(["done"]);
  });

  it("holds Done for refused shots until they are retried or left out", async () => {
    const { calls, net, open } = setup();
    net.put = (_id, name) => (name === "b" ? new UploadPutError("Refused.", false, 413) : null);
    const s = open();
    for (const name of ["a", "b", "c"]) await s.add([photo(name)]);
    s.finish();
    await settled();
    expect(states(s)).toEqual(["done", "failed", "done"]);
    expect(calls).not.toContain("complete u1");
    s.removeFailed();
    await settled();
    expect(calls.at(-1)).toBe("complete u1");
  });

  it("stops one shot the server keeps failing on from blocking the rest", async () => {
    const { net, phone, open } = setup();
    let tries = 0;
    net.put = (_id, name) => (name === "a" ? (tries++, new UploadPutError("Oops.", true, 500)) : null);
    const s = open(phone.store, [0]);
    await s.add([photo("a")]);
    await s.add([photo("b")]);
    await vi.waitFor(() => expect(states(s)).toEqual(["failed", "done"]));
    expect(tries).toBe(MAX_SERVER_ERRORS);
  });

  it("starts a new batch when the listing is gone", async () => {
    const { calls, net, open } = setup();
    net.itemGone = true;
    const s = open();
    await s.add([photo("a")], "item-1");
    await settled();
    expect(calls).toEqual(["create", "put u1 a"]);
    expect(s.getState().notice).toMatch(/new batch/);
  });

  it("completes on a later try, and Keep taking photos cancels Done meanwhile", async () => {
    const { calls, net, open } = setup();
    net.complete = new TypeError("Failed to fetch");
    const s = open();
    await s.add([photo("a")]);
    s.finish();
    await settled();
    expect(s.getState()).toMatchObject({ open: true, finishing: true, completing: false });
    s.keepOpen();
    net.complete = null;
    s.wake();
    await settled();
    expect(calls).not.toContain("complete u1");
    s.finish();
    await settled();
    expect(calls.at(-1)).toBe("complete u1");
  });

  it("still sends when the phone can't save, and says a shot is at risk until then", async () => {
    const { calls, net, open } = setup();
    const fail = async () => {
      throw new Error("no storage");
    };
    net.put = offline;
    const s = open({
      sessions: fail,
      shots: fail,
      saveSession: fail,
      deleteSession: fail,
      saveShot: fail,
      deleteShots: fail,
    });
    await s.add([photo("a")]);
    await settled();
    expect(s.atRisk()).toBe(true);
    net.put = () => null;
    s.wake();
    await settled();
    expect(calls).toEqual(["create", "put u1 a"]);
    expect(s.atRisk()).toBe(false);
  });

  it("keeps two tabs' offline shots with their own listings", async () => {
    const { calls, net, open, closeTabs } = setup();
    net.create = new TypeError("Failed to fetch");
    const tabs = [open(), open()];
    for (const t of tabs) await t.restore();
    await tabs[0].add([photo("a")], "item-A");
    await tabs[1].add([photo("b")], "item-B");
    await settled();

    closeTabs();
    net.create = null;
    const s = open();
    await s.restore();
    expect(s.getState().itemId).toBe("item-A");
    s.finish();
    await settled();
    // The other session comes up once this one is done.
    expect(s.getState()).toMatchObject({ open: true, loaded: true, itemId: "item-B" });
    s.finish();
    await settled();
    expect(calls).toEqual([
      "create for item-A", "put u1 a", "complete u1",
      "create for item-B", "put u2 b", "complete u2",
    ]);
  });

  it("leaves a session alone that is open in another tab", async () => {
    const { net, open } = setup();
    net.put = offline;
    await open().add([photo("a")]);
    await settled();
    const other = open();
    await other.restore();
    expect(other.getState()).toMatchObject({ loaded: true, open: false });
  });

  it("queues a new shot at once while restored thumbnails are still being made", async () => {
    const { calls, net, open, closeTabs, thumbs } = setup();
    net.put = offline;
    await open().add([photo("a")]);
    await settled();
    closeTabs();
    thumbs.make = () => new Promise(() => {}); // never done
    const s = open();
    await s.restore();
    void s.add([photo("b")]);
    s.finish();
    net.put = () => null;
    await settled();
    s.wake();
    await settled();
    expect(calls).toEqual(["create", "put u1 a", "put u1 b", "complete u1"]);
  });

  it("attaches a listing's photos only after its pending edits are saved", async () => {
    const { calls, open } = setup();
    const s = open();
    const saves = [false, true];
    s.setBeforeComplete(async (itemId) => {
      calls.push(`flush ${itemId}`);
      return saves.shift()!;
    });
    await s.add([photo("a")], "item-1");
    s.finish();
    await settled();
    expect(calls.at(-1)).toBe("flush item-1");
    expect(s.getState()).toMatchObject({ open: true, finishing: false, completing: false });
    expect(s.getState().error).toMatch(/not saved/);
    s.finish();
    await settled();
    expect(calls.slice(-2)).toEqual(["flush item-1", "complete u1"]);
  });

  it("ends when the only shot left is left out after its batch was closed", async () => {
    const { net, phone, open } = setup();
    net.put = () => new UploadPutError("Refused.", false, 413);
    const s = open();
    await s.add([photo("a")], "item-1");
    await settled();
    s.closedOnServer("u1");
    expect(s.getState().open).toBe(true);
    s.removeFailed();
    await settled();
    expect(s.getState().open).toBe(false);
    expect(phone.sessions.size).toBe(0);
  });
});
