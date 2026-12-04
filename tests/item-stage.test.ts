import { describe, expect, it } from "vitest";
import {
  ITEM_STAGES,
  STAGE_EVENTS,
  isBusy,
  isEditable,
  isItemStage,
  nextStage,
  type ItemStage,
  type StageEvent,
} from "@/lib/item-stage";

// Written out independently of the MOVES table in lib/item-stage.ts: every
// allowed move from spec §4. Anything not listed here must be refused.
const ALLOWED: [ItemStage, StageEvent, ItemStage][] = [
  ["grouped", "confirm", "writing"],
  ["writing", "written_ready", "ready"],
  ["writing", "write_failed", "write_error"],
  ["write_error", "retry", "writing"],
  ["post_error", "retry", "posting"],
  ["ready", "rewrite", "writing"],
  ["post_error", "rewrite", "writing"],
  ["ready", "post", "posting"],
  ["post_error", "post", "posting"],
  ["posting", "posted", "posted"],
  ["posting", "post_failed", "post_error"],
  ["grouped", "photos_changed", "grouped"],
  ["write_error", "photos_changed", "grouped"],
  ["ready", "photos_changed", "grouped"],
  ["post_error", "photos_changed", "grouped"],
];

describe("nextStage", () => {
  it("covers all 7 stages and 9 events", () => {
    expect(ITEM_STAGES).toHaveLength(7);
    expect(STAGE_EVENTS).toHaveLength(9);
  });

  for (const stage of ITEM_STAGES) {
    for (const event of STAGE_EVENTS) {
      const allowed = ALLOWED.find(([s, e]) => s === stage && e === event);
      const expected = allowed ? allowed[2] : null;
      it(`${stage} + ${event} → ${expected ?? "refused"}`, () => {
        expect(nextStage(stage, event)).toBe(expected);
      });
    }
  }
});

describe("stage predicates", () => {
  it("isBusy is true only while a job owns the item", () => {
    expect(ITEM_STAGES.filter(isBusy)).toEqual(["writing", "posting"]);
  });

  it("isEditable is true only for the review stages", () => {
    expect(ITEM_STAGES.filter(isEditable)).toEqual([
      "grouped",
      "write_error",
      "ready",
      "post_error",
    ]);
  });

  it("isItemStage accepts only known stages", () => {
    expect(isItemStage("ready")).toBe(true);
    expect(isItemStage("sold")).toBe(false);
    expect(isItemStage(3)).toBe(false);
  });
});
