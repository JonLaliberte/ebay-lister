import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { getDb } from "@/lib/server/db";
import { jobs } from "@/lib/server/schema";
import {
  BACKOFF_MS,
  MAX_ATTEMPTS,
  PauseQueueError,
  claimNext,
  enqueue,
  pausedReason,
  resumeQueue,
  type Job,
} from "@/lib/server/queue";
import { setSetting } from "@/lib/server/settings";
import {
  drainQueue,
  registerHandler,
  resetHandlersForTest,
  startWorker,
} from "@/lib/server/worker";

async function states() {
  const rows = await getDb().select().from(jobs).orderBy(jobs.subjectId);
  return rows.map((r) => `${r.subjectId}:${r.state}:${r.attempts}`);
}

describe.skipIf(!hasTestDb)("worker", () => {
  useTestDatabase();
  let stop: (() => void) | undefined;
  beforeEach(async () => {
    await resetTables();
    resetHandlersForTest();
  });
  afterEach(() => {
    stop?.();
    stop = undefined;
  });

  it("drainQueue runs every claimable job in pipeline order and completes it", async () => {
    const seen: string[] = [];
    registerHandler("write_item", async (job) => void seen.push(`write:${job.subjectId}`));
    registerHandler("sort_upload", async (job) => void seen.push(`sort:${job.subjectId}`));
    await enqueue("write_item", "item-1");
    await enqueue("sort_upload", "upload-1");
    expect(await drainQueue()).toBe(2);
    expect(seen).toEqual(["sort:upload-1", "write:item-1"]);
    expect(await states()).toEqual(["item-1:done:0", "upload-1:done:0"]);
  });

  it("leaves jobs of kinds without a handler queued", async () => {
    await enqueue("post_item", "item-1");
    expect(await drainQueue()).toBe(0);
    expect(await states()).toEqual(["item-1:queued:0"]);
  });

  it("calls onFinalFailure once, after the last counted attempt", async () => {
    const onFinalFailure = vi.fn(async (_job: Job, _error: unknown) => {});
    registerHandler(
      "write_item",
      async () => {
        throw new Error("model returned nonsense");
      },
      onFinalFailure,
    );
    await enqueue("write_item", "item-1");
    let t = Date.now();
    const now = () => new Date(t);
    expect(await drainQueue({ now })).toBe(1);
    t += BACKOFF_MS[0];
    expect(await drainQueue({ now })).toBe(1);
    expect(onFinalFailure).not.toHaveBeenCalled();
    t += BACKOFF_MS[1];
    expect(await drainQueue({ now })).toBe(1);
    expect(onFinalFailure).toHaveBeenCalledTimes(1);
    expect(onFinalFailure.mock.calls[0][0].subjectId).toBe("item-1");
    expect((onFinalFailure.mock.calls[0][1] as Error).message).toBe("model returned nonsense");
    expect(await states()).toEqual(["item-1:failed:3"]);
  });

  it("a job whose claim keeps expiring is failed by the reclaim itself, without ever running the handler again", async () => {
    const onFinalFailure = vi.fn(async (_job: Job, _error: unknown) => {});
    const handle = vi.fn(async () => {});
    registerHandler("write_item", handle, onFinalFailure);
    await enqueue("write_item", "item-1");

    // Simulate MAX_ATTEMPTS - 1 worker processes that each claim the job and
    // then crash before calling completeJob/failJob — the worker never gets
    // a chance to run drainQueue/startWorker's own bookkeeping for these.
    let last = await claimNext("write_item", new Date());
    for (let i = 0; i < MAX_ATTEMPTS - 1; i++) {
      last = await claimNext("write_item", new Date(last!.claimedUntil!.getTime() + 1));
    }
    const now = () => new Date(last!.claimedUntil!.getTime() + 1);

    // The next claim — made through drainQueue this time, like the real
    // worker would — is the one that pushes attempts to MAX_ATTEMPTS:
    // claimNext marks the job 'failed' itself, and the worker must report
    // that without running the handler.
    expect(await drainQueue({ now })).toBe(1);
    expect(handle).not.toHaveBeenCalled();
    expect(onFinalFailure).toHaveBeenCalledTimes(1);
    expect(onFinalFailure.mock.calls[0][0].subjectId).toBe("item-1");
    expect((onFinalFailure.mock.calls[0][1] as Error).message).toBe(
      "Job did not finish (process stopped repeatedly)",
    );
    expect(await states()).toEqual(["item-1:failed:3"]);
  });

  it("a rejecting onFinalFailure in the crash-loop branch is caught: drainQueue still resolves and the error is logged", async () => {
    const failure = new Error("notification webhook is down");
    const onFinalFailure = vi.fn(async () => {
      throw failure;
    });
    const handle = vi.fn(async () => {});
    registerHandler("write_item", handle, onFinalFailure);
    await enqueue("write_item", "item-1");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      let last = await claimNext("write_item", new Date());
      for (let i = 0; i < MAX_ATTEMPTS - 1; i++) {
        last = await claimNext("write_item", new Date(last!.claimedUntil!.getTime() + 1));
      }
      const now = () => new Date(last!.claimedUntil!.getTime() + 1);

      // runJob's "never throws" contract must hold even when caller-provided
      // onFinalFailure code rejects — drainQueue resolves normally instead of
      // rejecting or hanging.
      await expect(drainQueue({ now })).resolves.toBe(1);
      expect(onFinalFailure).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("onFinalFailure threw"),
        failure,
      );
      expect(await states()).toEqual(["item-1:failed:3"]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("a pause stops further claims without spending attempts; resume continues", async () => {
    let calls = 0;
    registerHandler("write_item", async () => {
      calls++;
      if (calls === 1) throw new PauseQueueError("OpenAI account is out of credit");
    });
    for (const id of ["item-1", "item-2", "item-3"]) await enqueue("write_item", id);
    expect(await drainQueue()).toBe(1);
    expect(await pausedReason()).toBe("OpenAI account is out of credit");
    expect(await drainQueue()).toBe(0);
    expect(await states()).toEqual(["item-1:queued:0", "item-2:queued:0", "item-3:queued:0"]);
    await resumeQueue();
    expect(await drainQueue()).toBe(3);
    expect(await states()).toEqual(["item-1:done:0", "item-2:done:0", "item-3:done:0"]);
  });

  it("startWorker runs at most CONCURRENCY jobs of a kind at once", async () => {
    let active = 0;
    let peak = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    registerHandler("write_item", async () => {
      active++;
      peak = Math.max(peak, active);
      await gate;
      active--;
    });
    for (let i = 0; i < 5; i++) await enqueue("write_item", `item-${i}`);
    stop = startWorker({ pollMs: 20 });
    await vi.waitFor(() => expect(active).toBe(3));
    await new Promise((r) => setTimeout(r, 100));
    expect(peak).toBe(3);
    release();
    await vi.waitFor(async () => expect((await states()).every((s) => s.endsWith(":done:0"))).toBe(true));
    expect(peak).toBe(3);
  });

  it("startWorker claims nothing while paused and picks up after resume", async () => {
    const handled: string[] = [];
    registerHandler("comps_item", async (job) => void handled.push(job.subjectId));
    await setSetting("queue_paused_reason", "paused for test");
    await enqueue("comps_item", "item-1");
    stop = startWorker({ pollMs: 20 });
    await new Promise((r) => setTimeout(r, 150));
    expect(handled).toEqual([]);
    await resumeQueue();
    await vi.waitFor(() => expect(handled).toEqual(["item-1"]));
    await vi.waitFor(async () => expect(await states()).toEqual(["item-1:done:0"]));
  });
});
