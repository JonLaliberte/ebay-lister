import { AsyncLocalStorage } from "node:async_hooks";
import type OpenAI from "openai";
import type {
  Response,
  ResponseCreateParamsNonStreaming,
} from "openai/resources/responses/responses";
export interface AiUsage {
  reviewJobId?: string;
  stage: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  ms: number;
  ok: boolean;
  estimatedUsd?: number;
  webSearches?: number;
}
const scope = new AsyncLocalStorage<AiUsage[]>();
export async function collectUsage<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; usage: AiUsage[] }> {
  const usage: AiUsage[] = [];
  return scope.run(usage, async () => ({ result: await fn(), usage }));
}
export function currentUsage(): AiUsage[] {
  return scope.getStore() ?? [];
}

// Every measured call is also handed to a process-wide sink; instrumentation.ts
// points it at the ai_usage table (lib/server/usage.ts). It lives on
// globalThis because Next.js can load this module more than once (separate
// bundles for instrumentation and route handlers), and every copy must report
// to the same place.
export type UsageSink = (row: AiUsage) => void;
const SINK = Symbol.for("lister.aiUsageSink");
type SinkHolder = { [SINK]?: UsageSink | null };

export function setUsageSink(sink: UsageSink | null): void {
  (globalThis as SinkHolder)[SINK] = sink;
}

/** Hands one call's usage to the sink. Never throws. */
export function reportUsage(row: AiUsage): void {
  try {
    (globalThis as SinkHolder)[SINK]?.(row);
  } catch (e) {
    console.warn(
      JSON.stringify({ event: "ai_usage_sink_failed", error: String(e) }),
    );
  }
}
// OpenAI list price for the hosted web_search tool: $10 per 1,000 calls.
export const WEB_SEARCH_USD = 0.01;

export async function measuredMessage(
  stage: string,
  client: OpenAI,
  params: ResponseCreateParamsNonStreaming,
  options?: Parameters<OpenAI["responses"]["create"]>[1],
): Promise<Response> {
  const start = Date.now();
  const model = String(params.model ?? "");
  let row: AiUsage = {
    stage,
    model,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    ms: 0,
    ok: false,
  };
  try {
    const r = await client.responses.create(params, options);
    const u = r.usage;
    const cached = u?.input_tokens_details?.cached_tokens ?? 0;
    const written = u?.input_tokens_details?.cache_write_tokens ?? 0;
    row = {
      ...row,
      model: r.model || model,
      // OpenAI's input_tokens includes cached tokens; split them out so the
      // rate math below charges each part once.
      input: Math.max(0, (u?.input_tokens ?? 0) - cached - written),
      output: u?.output_tokens ?? 0,
      cacheRead: cached,
      cacheWrite: written,
      ok: true,
    };
    // Estimates use standard list rates; raw counts are authoritative.
    const rates: Record<string, [number, number]> = {
      "gpt-6.3-astra": [8, 40],
      "gpt-6-astra": [10, 50],
      "gpt-6-sol": [2, 10],
      "gpt-6-luna": [0.1, 0.5],
    };
    const rate = rates[model];
    // Hosted web search is billed per call on top of tokens (its result
    // tokens are already in input_tokens).
    const searches = (r.output ?? []).filter(
      (o) => o.type === "web_search_call",
    ).length;
    if (rate)
      row.estimatedUsd =
        ((row.input + row.cacheWrite) * rate[0] +
          row.output * rate[1] +
          row.cacheRead * rate[0] * 0.1) /
          1e6 +
        searches * WEB_SEARCH_USD;
    if (searches) row.webSearches = searches;
    if (
      r.status === "incomplete" &&
      r.incomplete_details?.reason === "max_output_tokens"
    )
      throw new Error(
        "AI output was truncated. Retry with fewer requested fields.",
      );
    return r;
  } finally {
    row.ms = Date.now() - start;
    scope.getStore()?.push(row);
    console.info(JSON.stringify({ event: "ai_usage", ...row }));
    reportUsage(row);
  }
}

export function outputText(resp: Response): string {
  return (resp.output_text ?? "").trim();
}
