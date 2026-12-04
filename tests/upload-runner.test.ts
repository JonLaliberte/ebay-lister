import { describe, expect, it } from "vitest";
import { UploadPutError } from "@/lib/upload-client";
import { UploadRunner, type UploadFile, type UploadRow } from "@/lib/upload-runner";

const photo = (name: string, size = 1_000): UploadFile => ({ name, type: "image/jpeg", size });

interface Fake {
  runner: UploadRunner;
  calls: string[];
  serverChanges: () => number;
  // Names of photos whose PUT is refused (not retryable) until cleared.
  refuse: Set<string>;
  // PUTs wait on this until released.
  hold: (release: Promise<void>) => void;
  failComplete: (fail: boolean) => void;
}

function fake(): Fake {
  const calls: string[] = [];
  const refuse = new Set<string>();
  let held: Promise<void> = Promise.resolve();
  let completeFails = false;
  let n = 0;
  let changes = 0;
  const runner = new UploadRunner({
    createUpload: async (itemId: string | null) => {
      calls.push(itemId ? `create for ${itemId}` : "create");
      return { id: "u1" };
    },
    putPhoto: async (uploadId: string, row: UploadRow, onProgress: (loaded: number) => void) => {
      await held;
      calls.push(`put ${uploadId} ${row.file.name}`);
      if (refuse.has(row.file.name)) throw new UploadPutError("Refused.", false);
      onProgress(row.file.size);
    },
    completeUpload: async (uploadId: string) => {
      calls.push(`complete ${uploadId}`);
      if (completeFails) throw new Error("Could not finish the upload.");
    },
    newPhotoId: () => `p${++n}`,
    retryDelayMs: 0,
  });
  runner.onServerChange(() => changes++);
  return {
    runner,
    calls,
    serverChanges: () => changes,
    refuse,
    hold: (release) => (held = release),
    failComplete: (fail) => (completeFails = fail),
  };
}

describe("UploadRunner", () => {
  it("sends every photo, completes the upload and goes back to idle", async () => {
    const f = fake();
    await f.runner.start([photo("a.jpg"), photo("b.jpg")]);
    expect(f.calls).toEqual(["create", "put u1 a.jpg", "put u1 b.jpg", "complete u1"]);
    const s = f.runner.getState();
    expect(s.phase).toBe("idle");
    expect(s.uploadId).toBeNull();
    expect(s.rows).toEqual([]);
    expect(s.notice).toMatch(/sorting them into items/);
    expect(f.serverChanges()).toBeGreaterThan(0);
  });

  it("starts an upload for one item, and remembers which item after it ends", async () => {
    const f = fake();
    await f.runner.start([photo("a.jpg")], "item-1");
    expect(f.calls).toEqual(["create for item-1", "put u1 a.jpg", "complete u1"]);
    const s = f.runner.getState();
    expect(s.phase).toBe("idle");
    expect(s.itemId).toBe("item-1");
    // The listing's page shows the photos arriving; no "sorting" notice.
    expect(s.notice).toBe("");

    await f.runner.start([photo("b.jpg")]);
    expect(f.runner.getState().itemId).toBeNull();
  });

  it("stays busy, with the upload id and progress, until the photos are sent", async () => {
    const f = fake();
    let release!: () => void;
    f.hold(new Promise<void>((r) => (release = r)));
    const seen: string[] = [];
    f.runner.subscribe(() => seen.push(f.runner.getState().phase));
    const running = f.runner.start([photo("a.jpg")]);
    await Promise.resolve();
    expect(f.runner.busy()).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(f.runner.getState().uploadId).toBe("u1");
    expect(f.runner.getState().rows.map((r) => r.state)).toEqual(["sending"]);

    // A second choice of files while busy is ignored.
    await f.runner.start([photo("c.jpg")]);
    expect(f.calls.filter((c) => c === "create")).toHaveLength(1);

    release();
    await running;
    expect(f.runner.busy()).toBe(false);
    expect(seen).toContain("completing");
  });

  it("waits for a decision when photos fail: retry them, then it completes", async () => {
    const f = fake();
    f.refuse.add("b.jpg");
    await f.runner.start([photo("a.jpg"), photo("b.jpg")]);
    let s = f.runner.getState();
    expect(s.phase).toBe("decide");
    expect(f.runner.busy()).toBe(true);
    expect(s.rows.map((r) => [r.file.name, r.state, r.error])).toEqual([
      ["a.jpg", "done", undefined],
      ["b.jpg", "failed", "Refused."],
    ]);
    expect(f.calls).not.toContain("complete u1");

    f.refuse.clear();
    await f.runner.retryFailed();
    s = f.runner.getState();
    expect(f.calls.slice(-2)).toEqual(["put u1 b.jpg", "complete u1"]);
    expect(s.phase).toBe("idle");
  });

  it("sorts only the photos that arrived when asked", async () => {
    const f = fake();
    f.refuse.add("b.jpg");
    await f.runner.start([photo("a.jpg"), photo("b.jpg")]);
    await f.runner.sortArrived();
    expect(f.calls.at(-1)).toBe("complete u1");
    expect(f.runner.getState().phase).toBe("idle");
  });

  it("discards the upload here and says where the arrived photos went", async () => {
    const f = fake();
    f.refuse.add("b.jpg");
    await f.runner.start([photo("a.jpg"), photo("b.jpg")]);
    f.runner.discard();
    const s = f.runner.getState();
    expect(s.phase).toBe("idle");
    expect(s.uploadId).toBeNull();
    expect(s.notice).toBe("Upload discarded here. The 1 photo that arrived stays with it under Uploads.");
  });

  it("goes back to deciding when completing fails", async () => {
    const f = fake();
    f.failComplete(true);
    await f.runner.start([photo("a.jpg")]);
    const s = f.runner.getState();
    expect(s.phase).toBe("decide");
    expect(s.uploadId).toBe("u1");
    expect(s.error).toBe("Could not finish the upload.");
    f.failComplete(false);
    await f.runner.sortArrived();
    expect(f.runner.getState().phase).toBe("idle");
  });

  it("says which files are not photos and starts nothing when none are", async () => {
    const f = fake();
    await f.runner.start([{ name: "notes.pdf", type: "application/pdf", size: 10 }]);
    expect(f.calls).toEqual([]);
    expect(f.runner.getState().phase).toBe("idle");
    expect(f.runner.getState().error).toBe("notes.pdf is not a photo.");
  });
});
