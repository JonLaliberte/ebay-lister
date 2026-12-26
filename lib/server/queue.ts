import { and, asc, count, eq, gt, inArray, isNull, lt, lte, or } from "drizzle-orm";
import { getDb, type Db } from "./db";
import { jobs, settings } from "./schema";
import { getSetting, setSetting } from "./settings";
import { withDeadlockRetry } from "./tx";

// The job queue: one row per unit of background work, claimed by the worker
// with SELECT … FOR UPDATE SKIP LOCKED so two claimers never get the same row.
// A claim lasts CLAIM_MS; a job whose claim ran out (the process died mid-job)
// is claimable again, which is why every handler must be safe to re-run.

export type JobKind =
  | "sort_upload"
  | "write_item"
  | "prepare_item"
  | "review_item"
  | "comps_item"
  | "post_item";
export type Job = typeof jobs.$inferSelect;
export type JobHandler = (job: Job) => Promise<void>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

// Pipeline order; the worker and drainQueue visit kinds in this order.
export const JOB_KINDS: readonly JobKind[] = [
  "sort_upload",
  "write_item",
  "prepare_item",
  "comps_item",
  "review_item",
  "post_item",
];
export const CONCURRENCY: Record<JobKind, number> = {
  sort_upload: 1,
  write_item: 3,
  prepare_item: 3,
  comps_item: 2,
  review_item: 2,
  post_item: 2,
};
// Waits after a rate limit / transient failure (then stays at the last one),
// and between counted attempts.
export const BACKOFF_MS: readonly number[] = [30_000, 120_000, 600_000];
export const CLAIM_MS = 600_000;
export const MAX_ATTEMPTS = 3;
// Five automatic retries span 32.5 minutes of backoff. After the
// sixth transient failure, unlock the draft and show the last eBay error.
export const MAX_POST_TRANSIENT_FAILURES = 6;

const PAUSED_KEY = "queue_paused_reason";

// Rate limit or temporary outage: try again later without spending an attempt.
export class RetryLaterError extends Error {
  constructor(
    message: string,
    public delayMs?: number,
  ) {
    super(message);
    this.name = "RetryLaterError";
  }
}

// Missing authorization is a wait for the owner, not an eBay failure. It
// must not consume the posting retry budget while the account is disconnected.
export class WaitForConnectionError extends RetryLaterError {
  constructor(message: string, delayMs: number) {
    super(message, delayMs);
    this.name = "WaitForConnectionError";
  }
}

// Account-level failure (OpenAI key rejected, out of credit): every job would
// fail the same way, so stop the whole queue until the owner resumes it.
export class PauseQueueError extends Error {
  constructor(public reason: string) {
    super(reason);
    this.name = "PauseQueueError";
  }
}

// The subject changed after the job was queued; its result is thrown away.
export class StaleJobError extends Error {
  constructor(message = "The item changed after this job was queued.") {
    super(message);
    this.name = "StaleJobError";
  }
}

export function errorMessage(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.slice(0, 2000);
}

async function enqueueTx(
  tx: Tx,
  kind: JobKind,
  subjectId: string,
  subjectRevision: number,
  runAfter: Date,
): Promise<string> {
  const [queued] = await tx
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.subjectId, subjectId),
        eq(jobs.kind, kind),
        eq(jobs.state, "queued"),
        // A review retry may already own a paid response awaiting storage.
        kind === "review_item" ? eq(jobs.attempts, 0) : undefined,
      ),
    )
    .limit(1)
    .for("update");
  const now = new Date();
  if (queued) {
    await tx
      .update(jobs)
      .set({
        subjectRevision: Math.max(subjectRevision, queued.subjectRevision),
        runAfter: kind !== "review_item" && queued.runAfter < runAfter ? queued.runAfter : runAfter,
        attempts: 0,
        transientRetries: 0,
        lastError: null,
        updatedAt: now,
      })
      .where(eq(jobs.id, queued.id));
    return queued.id;
  }
  const id = crypto.randomUUID();
  await tx.insert(jobs).values({
    id,
    kind,
    subjectId,
    subjectRevision,
    state: "queued",
    attempts: 0,
    transientRetries: 0,
    runAfter,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

// Adds a job, or reuses a queued one for the same kind + subject (raising its
// revision, since it has not started and will read the latest state). A
// running job is never reused: it works on the revision it started with, and
// if that is out of date its result is discarded as stale, so the new request
// gets its own queued job behind it.
//
// Merging into a job that's currently backed off (attempts/transientRetries >
// 0, run_after in the future) also resets the backoff: a fresh request means
// there's new work to do right now, and shouldn't have to wait out an earlier
// failure's cooldown or arrive already carrying its retry count.
//
// Pass `tx` to run inside a caller-owned transaction — e.g. confirmItems
// moves an item to `writing` and queues its write_item in the same
// transaction, so a failed enqueue rolls the stage change back too. In that
// mode this function does no locking of its own beyond the caller's tx and
// isn't wrapped in withDeadlockRetry; the caller's transaction covers that.
export async function enqueue(
  kind: JobKind,
  subjectId: string,
  subjectRevision = 0,
  runAfter: Date = new Date(),
  tx?: Tx,
): Promise<string> {
  if (tx) return enqueueTx(tx, kind, subjectId, subjectRevision, runAfter);
  return withDeadlockRetry(() =>
    getDb().transaction((t) =>
      enqueueTx(t, kind, subjectId, subjectRevision, runAfter),
    ),
  );
}

// The message stamped on a job that ran out of counted attempts because its
// claim kept expiring — the worker process died mid-job every time, so no run
// ever got a chance to call completeJob/failJob itself.
export const CRASH_LOOP_ERROR = "Job did not finish (process stopped repeatedly)";

// Claims the oldest runnable job of this kind: queued and due, or running with
// an expired claim. Returns null when there is nothing to do.
//
// Reclaiming an expired claim counts as a failed attempt: nothing else ever
// will, since the run that held the claim vanished without calling
// completeJob or failJob. Without this, a job whose handler crashes the
// process on every attempt would be reclaimed and retried forever. When that
// counted attempt is the last one, the job is marked 'failed' here instead of
// being handed out again — the caller (worker.ts / drainQueue) recognizes a
// claimed job already in the 'failed' state and reports it as a final failure
// instead of running the handler.
export async function claimNext(
  kind: JobKind,
  now: Date = new Date(),
): Promise<Job | null> {
  return withDeadlockRetry(() =>
    getDb().transaction(async (tx) => {
      const [job] = await tx
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.kind, kind),
            or(
              and(eq(jobs.state, "queued"), lte(jobs.runAfter, now)),
              and(eq(jobs.state, "running"), lt(jobs.claimedUntil, now)),
            ),
          ),
        )
        .orderBy(asc(jobs.runAfter))
        .limit(1)
        .for("update", { skipLocked: true });
      if (!job) return null;

      if (job.state === "running") {
        const attempts = job.attempts + 1;
        if (attempts >= MAX_ATTEMPTS) {
          const lastError = CRASH_LOOP_ERROR;
          await tx
            .update(jobs)
            .set({ state: "failed", attempts, claimedUntil: null, lastError, updatedAt: now })
            .where(eq(jobs.id, job.id));
          return { ...job, state: "failed", attempts, claimedUntil: null, lastError, updatedAt: now };
        }
        const claimedUntil = new Date(now.getTime() + CLAIM_MS);
        await tx
          .update(jobs)
          .set({ state: "running", claimedUntil, attempts, updatedAt: now })
          .where(eq(jobs.id, job.id));
        return { ...job, state: "running", claimedUntil, attempts, updatedAt: now };
      }

      const claimedUntil = new Date(now.getTime() + CLAIM_MS);
      await tx
        .update(jobs)
        .set({ state: "running", claimedUntil, updatedAt: now })
        .where(eq(jobs.id, job.id));
      return { ...job, state: "running", claimedUntil, updatedAt: now };
    }),
  );
}

// Only takes effect while the row is still 'running' under exactly the claim
// this run holds — if the claim expired and another run has since taken (or
// finished) the job, this run lost the race and must not touch its state.
function claimFence(id: string, claimedUntil: Date | null) {
  return and(
    eq(jobs.id, id),
    eq(jobs.state, "running"),
    claimedUntil ? eq(jobs.claimedUntil, claimedUntil) : isNull(jobs.claimedUntil),
  );
}

// True while `job` is still 'running' under exactly the claim this run holds.
// A handler that is about to do something irreversible outside the database
// (post_item calling eBay) checks this first: once another run has reclaimed
// the job, this run must stop rather than race it. Not a lock — the claim can
// still be taken between this check and the call — but it bounds a stale run
// to that small window instead of the whole remaining handler.
export async function stillHoldsClaim(job: Job): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: jobs.id })
    .from(jobs)
    .where(claimFence(job.id, job.claimedUntil))
    .limit(1);
  return !!row;
}

function affectedRows(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  const n = (header as { affectedRows?: unknown } | undefined)?.affectedRows;
  return typeof n === "number" ? n : 0;
}

export async function completeJob(id: string, claimedUntil: Date): Promise<void> {
  const result = await getDb()
    .update(jobs)
    .set({ state: "done", claimedUntil: null, lastError: null, updatedAt: new Date() })
    .where(claimFence(id, claimedUntil));
  if (affectedRows(result) === 0)
    console.warn(
      `[queue] job ${id} lost its claim before it could be marked done; leaving it to whoever holds it now`,
    );
}

// Records a failed run and decides what happens next. `final` is true only
// when counted attempts or the posting retry budget are exhausted. The
// worker calls the handler's onFinalFailure so the item shows the error.
//
// Fenced the same way as completeJob: re-reads the row (locked) inside a
// transaction and only proceeds while it's still 'running' under this run's
// claim, so a run that outlived CLAIM_MS and lost the job to a second claimer
// can't overwrite that claimer's state. attempts/transientRetries come from
// this fresh read, never from the (possibly stale) `job` parameter.
export async function failJob(
  job: Job,
  error: unknown,
  now: Date = new Date(),
): Promise<{ final: boolean }> {
  const lastError = errorMessage(error);
  return withDeadlockRetry(() =>
    getDb().transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(jobs)
        .where(claimFence(job.id, job.claimedUntil))
        .for("update");
      if (!current) {
        console.warn(
          `[queue] ${job.kind} ${job.subjectId} (${job.id}) lost its claim before it could record a failure; leaving it to whoever holds it now`,
        );
        return { final: false };
      }

      const requeue = (
        runAfter: Date,
        extra: { attempts?: number; transientRetries?: number } = {},
      ) =>
        tx
          .update(jobs)
          .set({ state: "queued", runAfter, claimedUntil: null, lastError, updatedAt: now, ...extra })
          .where(eq(jobs.id, job.id));

      if (error instanceof WaitForConnectionError) {
        await requeue(new Date(now.getTime() + error.delayMs!));
        return { final: false };
      }
      if (error instanceof RetryLaterError) {
        const transientRetries = current.transientRetries + 1;
        if (current.kind === "post_item" && transientRetries >= MAX_POST_TRANSIENT_FAILURES) {
          await tx.update(jobs)
            .set({ state: "failed", transientRetries, claimedUntil: null, lastError, updatedAt: now })
            .where(eq(jobs.id, job.id));
          return { final: true };
        }
        const wait =
          error.delayMs ?? BACKOFF_MS[Math.min(current.transientRetries, BACKOFF_MS.length - 1)];
        await requeue(new Date(now.getTime() + wait), {
          transientRetries,
        });
        return { final: false };
      }
      if (error instanceof PauseQueueError) {
        await setSetting(PAUSED_KEY, error.reason);
        await requeue(now);
        return { final: false };
      }
      if (error instanceof StaleJobError) {
        await tx
          .update(jobs)
          .set({ state: "done", claimedUntil: null, lastError, updatedAt: now })
          .where(eq(jobs.id, job.id));
        return { final: false };
      }
      const attempts = current.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        await tx
          .update(jobs)
          .set({ state: "failed", attempts, claimedUntil: null, lastError, updatedAt: now })
          .where(eq(jobs.id, job.id));
        return { final: true };
      }
      await requeue(new Date(now.getTime() + BACKOFF_MS[attempts - 1]), { attempts });
      return { final: false };
    }),
  );
}

// Queued + running jobs; the page polls faster while this is above zero.
export async function countActiveJobs(): Promise<number> {
  const [row] = await getDb()
    .select({ n: count() })
    .from(jobs)
    .where(inArray(jobs.state, ["queued", "running"]));
  return Number(row?.n ?? 0);
}

export async function pausedReason(): Promise<string | null> {
  const reason = await getSetting<string | null>(PAUSED_KEY, null);
  return typeof reason === "string" && reason ? reason : null;
}

// Makes every queued job of this kind due now, e.g. posts that were waiting
// (WaitForConnectionError's fixed delay) for eBay to be connected. Running, done and
// failed jobs are untouched. Returns how many jobs were woken.
export async function runQueuedNow(kind: JobKind, now: Date = new Date()): Promise<number> {
  const [result] = await getDb()
    .update(jobs)
    .set({ runAfter: now })
    .where(and(eq(jobs.kind, kind), eq(jobs.state, "queued"), gt(jobs.runAfter, now)));
  return result.affectedRows;
}

export async function resumeQueue(): Promise<void> {
  await getDb().delete(settings).where(eq(settings.key, PAUSED_KEY));
}
