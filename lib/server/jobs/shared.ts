import type { ItemStage } from "@/lib/item-stage";
import { getItemRow, ItemNotFoundError, StageError, type ItemRow } from "@/lib/server/items";
import { StaleJobError, type Job } from "@/lib/server/queue";

export { errorMessage } from "@/lib/server/queue";
export type { ItemRow };

// Loads the job's item and checks that the job still applies. The item must
// exist, be in one of `stages` (any stage when omitted), and not have changed
// since the job was queued. If any check fails, the job's result would belong
// to an item that is gone, so the job is dropped.
export async function loadItemForJob(job: Job, stages?: readonly ItemStage[]): Promise<ItemRow> {
  const row = await getItemRow(job.subjectId);
  if (!row) throw new StaleJobError(`Item ${job.subjectId} no longer exists.`);
  if (stages && !stages.includes(row.stage as ItemStage))
    throw new StaleJobError(`Item ${row.sku} is ${row.stage}; ${job.kind} no longer applies.`);
  if (row.revision !== job.subjectRevision)
    throw new StaleJobError(`Item ${row.sku} changed since ${job.kind} was queued.`);
  return row;
}

// Runs a follow-up write for an item that may have moved on meanwhile
// (deleted, edited, or sent back to grouped). Those cases are expected, so they
// are not errors.
export async function ignoreMovedOn(fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof StaleJobError || e instanceof StageError || e instanceof ItemNotFoundError) return;
    throw e;
  }
}

// deleteItem cancels only queued jobs, so a running job's item can still
// vanish out from under it (items.ts's own writes then throw
// ItemNotFoundError, the same as a genuinely unknown id). A job has nothing
// left to do either way, exactly like a stale revision: this turns that
// error into a StaleJobError so the queue records the job as done, without
// spending an attempt or invoking onFinalFailure, instead of as a failure.
export async function translateMissingItem<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ItemNotFoundError) throw new StaleJobError(e.message);
    throw e;
  }
}
