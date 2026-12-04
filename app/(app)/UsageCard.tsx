"use client";

import { formatTokens, formatUsd } from "@/lib/format";
import { useUsageSummary } from "@/lib/use-usage-summary";
import type { UsageSummary } from "@/lib/types";

// One bar per day; dollars when any call was priced, else tokens.
export function Sparkline({ summary }: { summary: UsageSummary }) {
  const values = summary.daily.map((d) =>
    summary.estimatedUsd > 0 ? d.usd : d.tokens,
  );
  const max = Math.max(0, ...values);
  const w = 120;
  const h = 28;
  const bar = w / Math.max(1, values.length);
  return (
    <svg className="sparkline" viewBox={`0 0 ${w} ${h}`} width={w} height={h} aria-hidden="true">
      {values.map((v, i) => {
        const bh = max ? Math.max(1, (v / max) * h) : 1;
        return (
          <rect key={i} x={i * bar + 0.5} y={h - bh} width={Math.max(1, bar - 1)} height={bh} rx="1" />
        );
      })}
    </svg>
  );
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function UsageCard() {
  const { summary, error } = useUsageSummary();
  return (
    <section className="side-card usage-card" aria-label="AI usage">
      <h2 className="side-title">AI usage · last 30 days</h2>
      {summary ? (
        <>
          <p className="usage-cost">{formatUsd(summary.estimatedUsd)}</p>
          <p className="usage-meta">
            {formatTokens(summary.totalTokens)} tokens · {plural(summary.calls, "call")}
          </p>
          <Sparkline summary={summary} />
          {summary.unpricedCalls > 0 && (
            <p className="usage-note">
              {plural(summary.unpricedCalls, "call")} on models without a known
              price are not in the total.
            </p>
          )}
        </>
      ) : (
        <p className="usage-meta">{error ?? "Loading…"}</p>
      )}
    </section>
  );
}

export function UsagePanel() {
  const { summary, error } = useUsageSummary();
  return (
    <section className="panel" aria-labelledby="usage-heading">
      <h2 id="usage-heading" className="section-label">
        AI usage · last 30 days
      </h2>
      {summary ? (
        <>
          <dl className="usage-grid">
            <div><dt>Estimated cost</dt><dd>{formatUsd(summary.estimatedUsd)}</dd></div>
            <div><dt>Tokens</dt><dd>{formatTokens(summary.totalTokens)}</dd></div>
            <div><dt>Calls</dt><dd>{summary.calls}</dd></div>
            <div><dt>Failed calls</dt><dd>{summary.failedCalls}</dd></div>
          </dl>
          <Sparkline summary={summary} />
        </>
      ) : (
        <p>{error ?? "Loading…"}</p>
      )}
      <p className="footnote">
        Costs are estimates from list prices; token counts come from OpenAI.
        {summary?.unpricedCalls
          ? ` ${plural(summary.unpricedCalls, "call")} used models without a known price and are not in the cost.`
          : ""}
      </p>
    </section>
  );
}
