import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@/lib/server/db";
import { items, jobs, uploads } from "@/lib/server/schema";
import { autoCompleteIdleUploads } from "@/lib/server/uploads";
import { sweepRemovedPhotos } from "@/lib/server/retention";
import { enqueue, type JobKind } from "@/lib/server/queue";
import { withDeadlockRetry } from "@/lib/server/tx";

export const HOUSEKEEPING_INTERVAL_MS = 60 * 60 * 1000;

// One item's orphan check-and-enqueue, all under the item's own row lock so
// it can't race a legitimate transition. Every code path that both changes an
// item's stage and enqueues the job for it (confirmItems today; write_item's
// and post_item's own handlers once Tasks 8/9 land) does both in one
// transaction that locks the item first — so holding this lock for the whole
// check blocks any such transaction until we commit, and unblocks us with its
// fresh state (including its job) once it does. Returns whether a job was
// (re-)enqueued.
async function reenqueueItemOrphan(
  id: string,
  stage: "writing" | "posting",
  busyKinds: JobKind[],
  enqueueKind: JobKind,
  now: Date,
): Promise<boolean> {
  return withDeadlockRetry(() =>
    getDb().transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(items)
        .where(eq(items.id, id))
        .for("update");
      if (!row || row.stage !== stage) return false; // moved on since the snapshot
      const [busy] = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            eq(jobs.subjectId, id),
            inArray(jobs.kind, busyKinds),
            inArray(jobs.state, ["queued", "running"]),
          ),
        )
        .limit(1);
      if (busy) return false;
      await enqueue(enqueueKind, id, row.revision, now, tx);
      return true;
    }),
  );
}

// Same shape as reenqueueItemOrphan, for the one upload-side case (sorting).
async function reenqueueUploadOrphan(id: string, now: Date): Promise<boolean> {
  return withDeadlockRetry(() =>
    getDb().transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(uploads)
        .where(eq(uploads.id, id))
        .for("update");
      if (!row || row.state !== "sorting") return false;
      const [busy] = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            eq(jobs.subjectId, id),
            eq(jobs.kind, "sort_upload"),
            inArray(jobs.state, ["queued", "running"]),
          ),
        )
        .limit(1);
      if (busy) return false;
      await enqueue("sort_upload", id, 0, now, tx);
      return true;
    }),
  );
}

/**
 * Orphan recovery: a process can crash between a state change and the
 * enqueue that should follow it (e.g. confirmItems' job insert never
 * committed, or the worker died before requeuing), leaving an item or upload
 * sitting in a stage that implies a job should be running for it when none
 * is. Re-enqueues that missing work. Returns how many of each were found.
 *
 * The subject list is read once (a plain, unlocked snapshot), but each
 * subject's check-and-enqueue happens on its own, later, under that subject's
 * row lock — so a job that a concurrent transaction enqueues for it in the
 * meantime is always seen before we'd duplicate it (see
 * reenqueueItemOrphan/reenqueueUploadOrphan). Safe to run repeatedly: a
 * subject with a queued or running job of the right kind is left untouched,
 * and post_item's own handler re-checks eBay for the SKU before posting, so a
 * spurious re-enqueue there can't double-post.
 */
async function reenqueueOrphans(
  now: Date,
): Promise<{ writing: number; posting: number; sorting: number }> {
  const db = getDb();

  const writingIds = await db
    .select({ id: items.id })
    .from(items)
    .where(eq(items.stage, "writing"));
  let writing = 0;
  for (const { id } of writingIds) {
    if (
      await reenqueueItemOrphan(
        id,
        "writing",
        ["write_item", "prepare_item"],
        "write_item",
        now,
      )
    )
      writing++;
  }

  const postingIds = await db
    .select({ id: items.id })
    .from(items)
    .where(eq(items.stage, "posting"));
  let posting = 0;
  for (const { id } of postingIds) {
    if (
      await reenqueueItemOrphan(id, "posting", ["post_item"], "post_item", now)
    )
      posting++;
  }

  const sortingIds = await db
    .select({ id: uploads.id })
    .from(uploads)
    .where(eq(uploads.state, "sorting"));
  let sorting = 0;
  for (const { id } of sortingIds) {
    if (await reenqueueUploadOrphan(id, now)) sorting++;
  }

  return { writing, posting, sorting };
}

/**
 * Completes uploads idle for 24 h, deletes files of long-removed photos, and
 * re-enqueues jobs for items/uploads whose job was lost (process crash
 * between a state change and its enqueue).
 */
export async function runHousekeeping(now: Date = new Date()): Promise<void> {
  const completed = await autoCompleteIdleUploads(now);
  const swept = await sweepRemovedPhotos(now);
  const orphans = await reenqueueOrphans(now);
  const totalOrphans = orphans.writing + orphans.posting + orphans.sorting;
  if (completed > 0 || swept > 0 || totalOrphans > 0)
    console.info(
      JSON.stringify({ event: "housekeeping", completed, swept, ...orphans }),
    );
}

const g = globalThis as unknown as { __listerHousekeepingStop?: () => void };

/**
 * Runs housekeeping now and every hour. Skipped when LISTER_WORKER=off
 * (the same switch that keeps the worker from starting). Returns stop. A
 * second call while running returns the existing stop function, so a double
 * register() in dev never runs two timers (like startWorker).
 */
export function startHousekeeping(
  opts: { intervalMs?: number; run?: (now?: Date) => Promise<void> } = {},
): () => void {
  if (process.env.LISTER_WORKER === "off") return () => {};
  if (g.__listerHousekeepingStop) return g.__listerHousekeepingStop;
  const run = opts.run ?? runHousekeeping;
  let running = false;
  const tick = () => {
    if (running) return; // a slow sweep never overlaps the next one
    running = true;
    run()
      .catch((e) => console.error("[housekeeping]", e))
      .finally(() => {
        running = false;
      });
  };
  tick();
  const timer = setInterval(tick, opts.intervalMs ?? HOUSEKEEPING_INTERVAL_MS);
  timer.unref?.();
  const stop = () => {
    clearInterval(timer);
    if (g.__listerHousekeepingStop === stop) g.__listerHousekeepingStop = undefined;
  };
  g.__listerHousekeepingStop = stop;
  return stop;
}
