import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { getDb } from "@/lib/server/db";
import { jobs } from "@/lib/server/schema";
import {
  BACKOFF_MS,
  CLAIM_MS,
  CRASH_LOOP_ERROR,
  MAX_ATTEMPTS,
  MAX_POST_TRANSIENT_FAILURES,
  PauseQueueError,
  RetryLaterError,
  WaitForConnectionError,
  StaleJobError,
  claimNext,
  completeJob,
  countActiveJobs,
  enqueue,
  failJob,
  pausedReason,
  resumeQueue,
} from "@/lib/server/queue";

async function row(id: string) {
  const [r] = await getDb().select().from(jobs).where(eq(jobs.id, id));
  return r;
}

const T0 = new Date("2026-09-26T12:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);

describe.skipIf(!hasTestDb)("job queue", () => {
  useTestDatabase();
  beforeEach(() => resetTables());

  it("enqueue reuses a queued job for the same kind and subject, taking the newer revision", async () => {
    const a = await enqueue("write_item", "item-1", 2, T0);
    const b = await enqueue("write_item", "item-1", 5, T0);
    const c = await enqueue("write_item", "item-1", 3, T0);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect((await row(a)).subjectRevision).toBe(5);
    const other = await enqueue("comps_item", "item-1", 5, T0);
    expect(other).not.toBe(a);
    expect(await countActiveJobs()).toBe(2);
  });

  it("concurrent enqueues for one kind and subject make a single job", async () => {
    const ids = await Promise.all(
      Array.from({ length: 10 }, (_, i) => enqueue("prepare_item", "item-1", i, T0)),
    );
    expect(new Set(ids).size).toBe(1);
    expect(await countActiveJobs()).toBe(1);
    expect((await row(ids[0])).subjectRevision).toBe(9);
  });

  it("enqueue never merges into a running job, so a request made during a run is kept", async () => {
    const a = await enqueue("comps_item", "item-1", 4, T0);
    expect((await claimNext("comps_item", T0))?.id).toBe(a);
    const b = await enqueue("comps_item", "item-1", 4, T0);
    expect(b).not.toBe(a);
    expect((await row(b)).state).toBe("queued");
    expect(await enqueue("comps_item", "item-1", 5, T0)).toBe(b);
    expect((await row(b)).subjectRevision).toBe(5);
    expect((await row(a)).subjectRevision).toBe(4);
  });

  it("enqueue adds a new job once the previous one is done or failed", async () => {
    const a = await enqueue("write_item", "item-1", 1, T0);
    const claimed = await claimNext("write_item", T0);
    await completeJob(a, claimed!.claimedUntil!);
    const b = await enqueue("write_item", "item-1", 1, T0);
    expect(b).not.toBe(a);
  });

  it("enqueue merging into a backed-off queued job resets attempts and pulls run_after earlier", async () => {
    const id = await enqueue("write_item", "item-1", 0, T0);
    const claimed = await claimNext("write_item", T0);
    await failJob(claimed!, new Error("boom"), T0);
    let r = await row(id);
    expect(r).toMatchObject({ state: "queued", attempts: 1, lastError: "boom" });
    expect(r.runAfter.getTime()).toBe(T0.getTime() + BACKOFF_MS[0]);

    // A fresh request arrives before the backoff has elapsed; it should not
    // have to wait out the earlier failure's cooldown or inherit its count.
    const merged = await enqueue("write_item", "item-1", 0, T0);
    expect(merged).toBe(id);
    r = await row(id);
    expect(r).toMatchObject({
      state: "queued",
      attempts: 0,
      transientRetries: 0,
      lastError: null,
    });
    expect(r.runAfter.getTime()).toBe(T0.getTime());
  });

  it("enqueue merging keeps the earlier run_after when the new request asks for later", async () => {
    const id = await enqueue("write_item", "item-1", 0, T0);
    // A second request with a later runAfter should not push the job back.
    const merged = await enqueue("write_item", "item-1", 0, at(60_000));
    expect(merged).toBe(id);
    expect((await row(id)).runAfter.getTime()).toBe(T0.getTime());
  });

  it("enqueue runs inside a caller-supplied transaction and rolls back with it", async () => {
    await expect(
      getDb().transaction(async (tx) => {
        await enqueue("write_item", "item-1", 1, T0, tx);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await countActiveJobs()).toBe(0);
  });

  it("enqueue inside a caller-supplied transaction still merges into a queued job", async () => {
    const a = await enqueue("write_item", "item-1", 1, T0);
    const b = await getDb().transaction((tx) =>
      enqueue("write_item", "item-1", 4, T0, tx),
    );
    expect(b).toBe(a);
    expect((await row(a)).subjectRevision).toBe(4);
    expect(await countActiveJobs()).toBe(1);
  });

  it("claims only due jobs, oldest first, and marks them running with a claim", async () => {
    const later = await enqueue("write_item", "item-2", 0, at(60_000));
    const due = await enqueue("write_item", "item-1", 0, T0);
    const job = await claimNext("write_item", at(1000));
    expect(job?.id).toBe(due);
    expect(job?.state).toBe("running");
    expect(job?.claimedUntil?.getTime()).toBe(at(1000).getTime() + CLAIM_MS);
    expect((await row(due)).state).toBe("running");
    expect(await claimNext("write_item", at(1000))).toBeNull();
    expect((await claimNext("write_item", at(60_000)))?.id).toBe(later);
    expect(await claimNext("prepare_item", at(60_000))).toBeNull();
  });

  it("two concurrent claimers never get the same job", async () => {
    await enqueue("write_item", "item-1", 0, T0);
    const [a, b] = await Promise.all([
      claimNext("write_item", T0),
      claimNext("write_item", T0),
    ]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
  });

  it("ten concurrent claimers over ten jobs get ten different jobs", async () => {
    for (let i = 0; i < 10; i++) await enqueue("prepare_item", `item-${i}`, 0, T0);
    const claimed = await Promise.all(
      Array.from({ length: 10 }, () => claimNext("prepare_item", T0)),
    );
    const ids = claimed.filter(Boolean).map((j) => j!.id);
    expect(new Set(ids).size).toBe(ids.length);
    // Whatever SKIP LOCKED passed over is still claimable afterwards.
    let rest = 0;
    while (await claimNext("prepare_item", T0)) rest++;
    expect(ids.length + rest).toBe(10);
  });

  it("reclaims a running job whose claim has expired, counting it as an attempt", async () => {
    const id = await enqueue("post_item", "item-1", 0, T0);
    await claimNext("post_item", T0);
    expect(await claimNext("post_item", at(CLAIM_MS - 1))).toBeNull();
    const again = await claimNext("post_item", at(CLAIM_MS + 1));
    expect(again?.id).toBe(id);
    expect(again?.state).toBe("running");
    expect(again?.attempts).toBe(1);
    expect(again?.claimedUntil?.getTime()).toBe(at(CLAIM_MS + 1).getTime() + CLAIM_MS);
    expect((await row(id)).attempts).toBe(1);
  });

  it("fails a job whose claim keeps expiring once reclaims exhaust its attempts", async () => {
    const id = await enqueue("post_item", "item-1", 0, T0);
    // The fresh claim doesn't count as a reclaim; every claim after it does —
    // each simulates a worker process that died before it could call
    // completeJob/failJob itself.
    let last = await claimNext("post_item", T0);
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      const now = new Date(last!.claimedUntil!.getTime() + 1);
      last = await claimNext("post_item", now);
    }
    expect(last).toMatchObject({
      id,
      state: "failed",
      attempts: MAX_ATTEMPTS,
      claimedUntil: null,
      lastError: CRASH_LOOP_ERROR,
    });
    const r = await row(id);
    expect(r).toMatchObject({ state: "failed", attempts: MAX_ATTEMPTS, lastError: CRASH_LOOP_ERROR });
    expect(await countActiveJobs()).toBe(0);
    // A failed job is no longer claimable.
    expect(await claimNext("post_item", at(10 * CLAIM_MS))).toBeNull();
  });

  it("completeJob marks the job done", async () => {
    const id = await enqueue("write_item", "item-1", 0, T0);
    const claimed = await claimNext("write_item", T0);
    await completeJob(id, claimed!.claimedUntil!);
    const r = await row(id);
    expect(r.state).toBe("done");
    expect(r.claimedUntil).toBeNull();
    expect(await countActiveJobs()).toBe(0);
  });

  it("completeJob does nothing once another run has reclaimed the job's expired claim", async () => {
    const id = await enqueue("write_item", "item-1", 0, T0);
    const first = await claimNext("write_item", T0);
    const second = await claimNext("write_item", at(CLAIM_MS + 1));
    expect(second?.id).toBe(id);
    // The stale first run finally finishes and tries to record completion —
    // it must not clobber the second run's claim.
    await completeJob(id, first!.claimedUntil!);
    const r = await row(id);
    expect(r.state).toBe("running");
    expect(r.claimedUntil?.getTime()).toBe(second!.claimedUntil!.getTime());
  });

  it("failJob does nothing once another run has reclaimed the job's expired claim", async () => {
    const id = await enqueue("write_item", "item-1", 0, T0);
    const first = await claimNext("write_item", T0);
    const second = await claimNext("write_item", at(CLAIM_MS + 1));
    expect(second?.id).toBe(id);
    // The stale first run finally finishes (with an error) — its result must
    // be discarded, not applied on top of the second run's claim.
    expect(await failJob(first!, new Error("stale failure"), at(CLAIM_MS + 1))).toEqual({
      final: false,
    });
    const r = await row(id);
    expect(r.state).toBe("running");
    // Only the reclaim's own increment happened, not a second one from the
    // stale failJob call.
    expect(r.attempts).toBe(1);
    expect(r.lastError).toBeNull();
    expect(r.claimedUntil?.getTime()).toBe(second!.claimedUntil!.getTime());
  });

  it("other errors count attempts, back off 30 s then 2 min, and fail on the third", async () => {
    const id = await enqueue("write_item", "item-1", 0, T0);

    let job = (await claimNext("write_item", T0))!;
    expect(await failJob(job, new Error("boom 1"), T0)).toEqual({ final: false });
    let r = await row(id);
    expect(r).toMatchObject({ state: "queued", attempts: 1, lastError: "boom 1", claimedUntil: null });
    expect(r.runAfter.getTime()).toBe(T0.getTime() + BACKOFF_MS[0]);

    expect(await claimNext("write_item", at(BACKOFF_MS[0] - 1))).toBeNull();
    job = (await claimNext("write_item", at(BACKOFF_MS[0])))!;
    expect(await failJob(job, new Error("boom 2"), at(BACKOFF_MS[0]))).toEqual({ final: false });
    r = await row(id);
    expect(r.attempts).toBe(2);
    expect(r.runAfter.getTime()).toBe(at(BACKOFF_MS[0] + BACKOFF_MS[1]).getTime());

    job = (await claimNext("write_item", at(BACKOFF_MS[0] + BACKOFF_MS[1])))!;
    expect(await failJob(job, new Error("boom 3"))).toEqual({ final: true });
    r = await row(id);
    expect(r).toMatchObject({ state: "failed", attempts: 3, lastError: "boom 3" });
    expect(await countActiveJobs()).toBe(0);
  });

  it("RetryLaterError requeues without counting, stepping 30 s, 2 min, 10 min, 10 min", async () => {
    const id = await enqueue("comps_item", "item-1", 0, T0);
    let now = T0;
    for (const wait of [30_000, 120_000, 600_000, 600_000]) {
      const job = (await claimNext("comps_item", now))!;
      expect(job.id).toBe(id);
      expect(await failJob(job, new RetryLaterError("429"), now)).toEqual({ final: false });
      const r = await row(id);
      expect(r.state).toBe("queued");
      expect(r.attempts).toBe(0);
      expect(r.runAfter.getTime()).toBe(now.getTime() + wait);
      now = r.runAfter;
    }
    expect((await row(id)).transientRetries).toBe(4);
  });

  it("RetryLaterError with delayMs overrides the backoff", async () => {
    const id = await enqueue("post_item", "item-1", 0, T0);
    const job = (await claimNext("post_item", T0))!;
    await failJob(job, new RetryLaterError("eBay not connected", 5_000), T0);
    expect((await row(id)).runAfter.getTime()).toBe(T0.getTime() + 5_000);
  });

  it("bounds transient post failures using the stored count, preserving the final message", async () => {
    const id = await enqueue("post_item", "item-1", 0, T0);
    let now = T0;
    for (let n = 1; n <= MAX_POST_TRANSIENT_FAILURES; n++) {
      const job = (await claimNext("post_item", now))!;
      // A stale caller count must not defeat the bound: failJob reads its lock.
      expect(await failJob({ ...job, transientRetries: 0 }, new RetryLaterError("eBay error 25001"), now))
        .toEqual({ final: n === MAX_POST_TRANSIENT_FAILURES });
      const current = await row(id);
      expect(current.attempts).toBe(0);
      expect(current.transientRetries).toBe(n);
      if (n < MAX_POST_TRANSIENT_FAILURES) {
        expect(current.state).toBe("queued");
        expect(current.runAfter.getTime() - now.getTime()).toBe(BACKOFF_MS[Math.min(n - 1, 2)]);
        now = current.runAfter;
      }
    }
    expect(await row(id)).toMatchObject({ state: "failed", lastError: "eBay error 25001", claimedUntil: null });
    expect(await claimNext("post_item", at(100 * CLAIM_MS))).toBeNull();
  });

  it("does not spend transient retries while waiting for the eBay connection", async () => {
    const id = await enqueue("post_item", "item-1", 0, T0);
    let now = T0;
    for (let n = 0; n < MAX_POST_TRANSIENT_FAILURES + 2; n++) {
      const job = (await claimNext("post_item", now))!;
      expect(await failJob(job, new WaitForConnectionError("Connect eBay", 300_000), now)).toEqual({ final: false });
      const current = await row(id);
      expect(current).toMatchObject({ state: "queued", attempts: 0, transientRetries: 0 });
      now = current.runAfter;
    }
  });

  it("PauseQueueError pauses the queue and requeues the job uncounted; resume clears it", async () => {
    const id = await enqueue("write_item", "item-1", 0, T0);
    const job = (await claimNext("write_item", T0))!;
    expect(await failJob(job, new PauseQueueError("OpenAI rejected your API key"), T0)).toEqual({
      final: false,
    });
    expect(await pausedReason()).toBe("OpenAI rejected your API key");
    const r = await row(id);
    expect(r).toMatchObject({ state: "queued", attempts: 0, transientRetries: 0 });
    expect(r.runAfter.getTime()).toBe(T0.getTime());
    await resumeQueue();
    expect(await pausedReason()).toBeNull();
  });

  it("StaleJobError marks the job done without counting", async () => {
    const id = await enqueue("write_item", "item-1", 0, T0);
    const job = (await claimNext("write_item", T0))!;
    expect(await failJob(job, new StaleJobError(), T0)).toEqual({ final: false });
    expect(await row(id)).toMatchObject({ state: "done", attempts: 0 });
  });
});
