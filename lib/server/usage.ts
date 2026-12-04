import crypto from "node:crypto";
import type { AiUsage } from "@/lib/ai-usage";
import type { UsageSummary } from "@/lib/types";
import { getDb } from "@/lib/server/db";
import { aiUsage } from "@/lib/server/schema";
import { gte } from "drizzle-orm";

/** Saves one OpenAI call to the ai_usage ledger. */
export async function recordUsage(row: AiUsage, at = new Date()): Promise<void> {
  await getDb()
    .insert(aiUsage)
    .values({
      id: crypto.randomUUID(),
      stage: row.stage.slice(0, 32),
      model: (row.model || "unknown").slice(0, 64),
      inputTokens: row.input,
      outputTokens: row.output,
      cacheReadTokens: row.cacheRead,
      cacheWriteTokens: row.cacheWrite,
      estimatedUsd: row.estimatedUsd ?? null,
      ok: row.ok,
      ms: row.ms,
      createdAt: at,
    });
}

// The sink instrumentation.ts installs. Fire and forget: the OpenAI call that
// produced the row has already finished, and a failed insert only loses one
// ledger row (the console line from measuredMessage still has it).
export function usageSink(row: AiUsage): void {
  void recordUsage(row).catch((e) =>
    console.warn(
      JSON.stringify({ event: "ai_usage_record_failed", error: String(e) }),
    ),
  );
}

const DAY_MS = 86_400_000;

/**
 * Totals for the last `days` UTC calendar days, today included. Rows are
 * summed in code: a month of calls is a few thousand rows at most.
 */
export async function usageSummary(days = 30, now = new Date()): Promise<UsageSummary> {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const start = new Date(today - (days - 1) * DAY_MS);
  const rows = await getDb().select().from(aiUsage).where(gte(aiUsage.createdAt, start));

  const daily = Array.from({ length: days }, (_, i) => ({
    date: new Date(start.getTime() + i * DAY_MS).toISOString().slice(0, 10),
    usd: 0,
    tokens: 0,
  }));
  const byDate = new Map(daily.map((d) => [d.date, d]));
  const summary: UsageSummary = {
    days,
    since: start.toISOString(),
    calls: 0,
    failedCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    estimatedUsd: 0,
    unpricedCalls: 0,
    daily,
  };
  for (const r of rows) {
    const tokens = r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
    const usd = r.estimatedUsd ?? 0;
    summary.calls++;
    if (!r.ok) summary.failedCalls++;
    if (r.estimatedUsd === null && tokens > 0) summary.unpricedCalls++;
    summary.inputTokens += r.inputTokens;
    summary.outputTokens += r.outputTokens;
    summary.totalTokens += tokens;
    summary.estimatedUsd += usd;
    const day = byDate.get(r.createdAt.toISOString().slice(0, 10));
    if (day) {
      day.usd += usd;
      day.tokens += tokens;
    }
  }
  return summary;
}
