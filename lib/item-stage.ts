// Item lifecycle. Every stage change goes through nextStage() so the allowed
// moves live in one table (spec §4):
//
//   grouped ──confirm──▶ writing ──▶ ready ──post──▶ posting ──▶ posted
//   write_error ──retry──▶ writing        post_error ──retry/post──▶ posting
//   ready / post_error ──rewrite──▶ writing (write the listing again from scratch)
//   photo changes send grouped / write_error / ready / post_error back to grouped
export type ItemStage =
  | "grouped"
  | "writing"
  | "write_error"
  | "ready"
  | "posting"
  | "post_error"
  | "posted";

export type StageEvent =
  | "confirm" // grouped → writing
  | "written_ready" // writing → ready (write + prepare done, prepare may have failed)
  | "write_failed" // writing → write_error
  | "retry" // write_error → writing; post_error → posting
  | "rewrite" // ready | post_error → writing
  | "post" // ready | post_error → posting
  | "posted" // posting → posted
  | "post_failed" // posting → post_error
  | "photos_changed"; // grouped | write_error | ready | post_error → grouped

export const ITEM_STAGES: readonly ItemStage[] = [
  "grouped",
  "writing",
  "write_error",
  "ready",
  "posting",
  "post_error",
  "posted",
];

export const STAGE_EVENTS: readonly StageEvent[] = [
  "confirm",
  "written_ready",
  "write_failed",
  "retry",
  "rewrite",
  "post",
  "posted",
  "post_failed",
  "photos_changed",
];

const MOVES: Record<StageEvent, Partial<Record<ItemStage, ItemStage>>> = {
  confirm: { grouped: "writing" },
  written_ready: { writing: "ready" },
  write_failed: { writing: "write_error" },
  retry: { write_error: "writing", post_error: "posting" },
  rewrite: { ready: "writing", post_error: "writing" },
  post: { ready: "posting", post_error: "posting" },
  posted: { posting: "posted" },
  post_failed: { posting: "post_error" },
  photos_changed: {
    grouped: "grouped",
    write_error: "grouped",
    ready: "grouped",
    post_error: "grouped",
  },
};

/** The stage `event` moves an item in `stage` to, or null when not allowed. */
export function nextStage(
  stage: ItemStage,
  event: StageEvent,
): ItemStage | null {
  return MOVES[event]?.[stage] ?? null;
}

/** A job owns the item; the owner can't edit it until the job finishes. */
export function isBusy(stage: ItemStage): boolean {
  return stage === "writing" || stage === "posting";
}

/** The owner may edit listing fields and photos. */
export function isEditable(stage: ItemStage): boolean {
  return (
    stage === "grouped" ||
    stage === "write_error" ||
    stage === "ready" ||
    stage === "post_error"
  );
}

export function isItemStage(value: unknown): value is ItemStage {
  return (ITEM_STAGES as readonly unknown[]).includes(value);
}
