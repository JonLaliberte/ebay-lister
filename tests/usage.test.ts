import { beforeEach, describe, expect, it } from "vitest";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";
import { getDb } from "@/lib/server/db";
import { aiUsage } from "@/lib/server/schema";
import { recordUsage, usageSummary } from "@/lib/server/usage";
import type { AiUsage } from "@/lib/ai-usage";
import { NextRequest } from "next/server";
import { GET as getUsage } from "@/app/api/usage/route";

const call = (over: Partial<AiUsage> = {}): AiUsage => ({
  stage: "analyze",
  model: "gpt-6-sol",
  input: 1000,
  output: 200,
  cacheRead: 100,
  cacheWrite: 0,
  ms: 1200,
  ok: true,
  estimatedUsd: 0.004,
  ...over,
});

describe.skipIf(!hasTestDb)("ai usage ledger", () => {
  useTestDatabase();
  beforeEach(resetTables);

  it("records one row per call", async () => {
    const at = new Date("2026-09-20T12:00:00.000Z");
    await recordUsage(call(), at);
    await recordUsage(call({ stage: "sort", estimatedUsd: undefined, ok: false }), at);
    const rows = await getDb().select().from(aiUsage);
    expect(rows).toHaveLength(2);
    const analyze = rows.find((r) => r.stage === "analyze")!;
    expect(analyze).toMatchObject({
      model: "gpt-6-sol",
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
      estimatedUsd: 0.004,
      ok: true,
      ms: 1200,
    });
    expect(analyze.createdAt.toISOString()).toBe(at.toISOString());
    const sort = rows.find((r) => r.stage === "sort")!;
    expect(sort.estimatedUsd).toBeNull();
    expect(sort.ok).toBe(false);
  });

  it("clips over-long stage and model names instead of failing", async () => {
    await recordUsage(call({ stage: "s".repeat(80), model: "m".repeat(200) }));
    const [row] = await getDb().select().from(aiUsage);
    expect(row.stage).toHaveLength(32);
    expect(row.model).toHaveLength(64);
  });

  const NOW = new Date("2026-09-27T15:00:00.000Z");

  it("sums calls in the window and leaves older ones out", async () => {
    await recordUsage(call({ estimatedUsd: 0.5 }), new Date("2026-09-27T01:00:00.000Z"));
    await recordUsage(call({ estimatedUsd: 0.25, ok: false }), new Date("2026-08-29T00:00:00.000Z"));
    await recordUsage(call({ estimatedUsd: 9 }), new Date("2026-08-28T23:59:59.000Z")); // day 31
    const s = await usageSummary(30, NOW);
    expect(s.since).toBe("2026-08-29T00:00:00.000Z");
    expect(s.calls).toBe(2);
    expect(s.failedCalls).toBe(1);
    expect(s.estimatedUsd).toBeCloseTo(0.75, 10);
    expect(s.inputTokens).toBe(2000);
    expect(s.outputTokens).toBe(400);
    expect(s.totalTokens).toBe(2600);
  });

  it("returns one zero-filled entry per day, oldest first, ending today", async () => {
    await recordUsage(call({ estimatedUsd: 0.1 }), new Date("2026-09-25T10:00:00.000Z"));
    await recordUsage(call({ estimatedUsd: 0.2 }), new Date("2026-09-25T20:00:00.000Z"));
    const s = await usageSummary(3, NOW);
    expect(s.daily.map((d) => d.date)).toEqual(["2026-09-25", "2026-09-26", "2026-09-27"]);
    expect(s.daily[0].usd).toBeCloseTo(0.3, 10);
    expect(s.daily[0].tokens).toBe(2600);
    expect(s.daily[1]).toEqual({ date: "2026-09-26", usd: 0, tokens: 0 });
  });

  it("counts calls on unpriced models separately", async () => {
    await recordUsage(call({ estimatedUsd: undefined, model: "new-model" }), NOW);
    await recordUsage(call({ estimatedUsd: undefined, input: 0, output: 0, cacheRead: 0 }), NOW);
    const s = await usageSummary(30, NOW);
    expect(s.unpricedCalls).toBe(1); // the zero-token (failed) call isn't "unpriced"
    expect(s.estimatedUsd).toBe(0);
  });

  it("GET /api/usage returns the summary and rejects bad days", async () => {
    await recordUsage(call({ estimatedUsd: 0.5 }));
    const res = await getUsage(new NextRequest("http://localhost/api/usage"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.days).toBe(30);
    expect(body.calls).toBe(1);
    expect(body.daily).toHaveLength(30);
    for (const bad of ["0", "366", "1.5", "abc"]) {
      const r = await getUsage(new NextRequest(`http://localhost/api/usage?days=${bad}`));
      expect(r.status).toBe(400);
      expect((await r.json()).code).toBe("BAD_DAYS");
    }
  });
});
