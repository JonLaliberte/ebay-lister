import {
  CONCURRENCY,
  CRASH_LOOP_ERROR,
  JOB_KINDS,
  claimNext,
  completeJob,
  failJob,
  pausedReason,
  type Job,
  type JobHandler,
  type JobKind,
} from "./queue";

// The background worker: polls the queue for every job kind that has a
// handler, runs up to CONCURRENCY[kind] of each at once, and records the
// outcome. It lives in the web process (started from instrumentation.ts) but
// depends only on the queue, so it can move to its own container later.

export type FinalFailureHandler = (job: Job, error: unknown) => Promise<void>;

interface Registration {
  handle: JobHandler;
  onFinalFailure?: FinalFailureHandler;
}

const handlers = new Map<JobKind, Registration>();

// onFinalFailure runs once, after a job's last counted attempt fails (the
// write and post handlers use it to put the item into its error stage).
export function registerHandler(
  kind: JobKind,
  handler: JobHandler,
  onFinalFailure?: FinalFailureHandler,
): void {
  handlers.set(kind, { handle: handler, onFinalFailure });
}

export function resetHandlersForTest(): void {
  if (process.env.NODE_ENV !== "test")
    throw new Error("resetHandlersForTest is only for tests.");
  handlers.clear();
}

// Kinds without a handler are never claimed, so their jobs wait (without
// spending attempts) instead of failing.
function registeredKinds(): JobKind[] {
  return JOB_KINDS.filter((k) => handlers.has(k));
}

// Runs one claimed job and records the result. Never throws: a failure to
// record (database down) leaves the claim to expire, and the job runs again.
async function runJob(job: Job, now: () => Date): Promise<void> {
  const reg = handlers.get(job.kind as JobKind);
  if (job.state === "failed") {
    // claimNext already found this job's claim expired one time too many and
    // marked it 'failed' itself (its process must have crashed before it
    // could call completeJob/failJob). Report the final failure without
    // running the handler again. onFinalFailure is caller-provided code, so —
    // same as the normal final-failure path below — it's wrapped: an
    // unhandled rejection here would reject the `void runJob(...)` promise in
    // startWorker's tick loop (which can crash the process, the very failure
    // mode this branch exists to handle) or escape drainQueue to its caller.
    console.warn(
      `[worker] ${job.kind} ${job.subjectId} failed (final, claim kept expiring): ${job.lastError}`,
    );
    try {
      if (reg?.onFinalFailure)
        await reg.onFinalFailure(job, new Error(job.lastError || CRASH_LOOP_ERROR));
    } catch (e) {
      console.error(`[worker] onFinalFailure threw for job ${job.id}`, e);
    }
    return;
  }
  try {
    if (!reg) throw new Error(`No handler registered for job kind ${job.kind}.`);
    await reg.handle(job);
    // job.claimedUntil is always set on a 'running' job returned by claimNext.
    await completeJob(job.id, job.claimedUntil!);
  } catch (error) {
    try {
      const { final } = await failJob(job, error, now());
      console.warn(
        `[worker] ${job.kind} ${job.subjectId} failed${final ? " (final)" : ""}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      if (final && reg?.onFinalFailure) await reg.onFinalFailure(job, error);
    } catch (e) {
      console.error(`[worker] could not record the result of job ${job.id}`, e);
    }
  }
}

const g = globalThis as unknown as { __listerWorkerStop?: () => void };

// Starts polling. Returns a function that stops it (running jobs finish on
// their own). A second call while running returns the existing stop function,
// so a double register() in dev never runs two pollers.
export function startWorker(opts: { pollMs?: number } = {}): () => void {
  if (g.__listerWorkerStop) return g.__listerWorkerStop;
  const pollMs = opts.pollMs ?? 1000;
  const inFlight = new Map<JobKind, number>();
  let stopped = false;
  let ticking = false;

  const tick = async () => {
    if (stopped || ticking) return;
    ticking = true;
    try {
      // While paused, running jobs finish but nothing new starts.
      if (await pausedReason()) return;
      for (const kind of registeredKinds()) {
        while (!stopped && (inFlight.get(kind) ?? 0) < CONCURRENCY[kind]) {
          const job = await claimNext(kind);
          if (!job) break;
          inFlight.set(kind, (inFlight.get(kind) ?? 0) + 1);
          void runJob(job, () => new Date()).finally(() => {
            inFlight.set(kind, (inFlight.get(kind) ?? 1) - 1);
            void tick();
          });
        }
      }
    } catch (e) {
      // Usually the database is unreachable; try again on the next tick.
      console.error("[worker] poll failed", e);
    } finally {
      ticking = false;
    }
  };

  const timer = setInterval(() => void tick(), pollMs);
  timer.unref?.();
  void tick();
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    if (g.__listerWorkerStop === stop) g.__listerWorkerStop = undefined;
  };
  g.__listerWorkerStop = stop;
  return stop;
}

// Test helper: runs claimable jobs one at a time, in pipeline order, until
// none are left (or the queue pauses). `now` lets a test step past backoff
// waits. Returns how many jobs ran.
export async function drainQueue(
  opts: { now?: () => Date; maxJobs?: number } = {},
): Promise<number> {
  const now = opts.now ?? (() => new Date());
  const maxJobs = opts.maxJobs ?? 1000;
  let ran = 0;
  while (ran < maxJobs) {
    if (await pausedReason()) break;
    let job: Job | null = null;
    for (const kind of registeredKinds()) {
      job = await claimNext(kind, now());
      if (job) break;
    }
    if (!job) break;
    await runJob(job, now);
    ran++;
  }
  return ran;
}
