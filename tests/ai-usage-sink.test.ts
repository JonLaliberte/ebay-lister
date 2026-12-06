import type OpenAI from "openai";
import { afterEach, describe, expect, it } from "vitest";
import { measuredMessage, setUsageSink, type AiUsage } from "@/lib/ai-usage";

function client(create: () => Promise<unknown>): OpenAI {
  return { responses: { create } } as unknown as OpenAI;
}

const ok = () =>
  client(async () => ({
    model: "gpt-6-sol",
    status: "completed",
    output_text: "ok",
    usage: {
      input_tokens: 1000,
      output_tokens: 200,
      input_tokens_details: { cached_tokens: 100 },
    },
  }));

describe("usage sink", () => {
  afterEach(() => setUsageSink(null));

  it("reports each measured call with its tokens and estimated cost", async () => {
    const rows: AiUsage[] = [];
    setUsageSink((r) => rows.push(r));
    await measuredMessage("analyze", ok(), { model: "gpt-6-sol", input: "hi" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      stage: "analyze",
      model: "gpt-6-sol",
      input: 900,
      output: 200,
      cacheRead: 100,
      cacheWrite: 0,
      ok: true,
    });
    // (900 × $2 + 200 × $10 + 100 × $2 × 0.1) per million tokens
    expect(rows[0].estimatedUsd).toBeCloseTo(0.00382, 8);
  });

  it("adds the per-call price of each web search", async () => {
    const rows: AiUsage[] = [];
    setUsageSink((r) => rows.push(r));
    await measuredMessage(
      "analysis",
      client(async () => ({
        model: "gpt-6-sol",
        status: "completed",
        output_text: "ok",
        output: [{ type: "web_search_call" }, { type: "web_search_call" }, { type: "message" }],
        usage: { input_tokens: 1000, output_tokens: 200 },
      })),
      { model: "gpt-6-sol", input: "hi" },
    );
    // (1000 × $2 + 200 × $10) per million tokens + 2 × $0.01
    expect(rows[0].estimatedUsd).toBeCloseTo(0.024, 8);
  });

  it("reports failed calls too", async () => {
    const rows: AiUsage[] = [];
    setUsageSink((r) => rows.push(r));
    await expect(
      measuredMessage(
        "sort",
        client(async () => {
          throw new Error("boom");
        }),
        { model: "gpt-6-sol", input: "hi" },
      ),
    ).rejects.toThrow("boom");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stage: "sort", ok: false, input: 0, output: 0 });
  });

  it("a sink that throws does not break the call", async () => {
    setUsageSink(() => {
      throw new Error("database down");
    });
    await expect(
      measuredMessage("analyze", ok(), { model: "gpt-6-sol", input: "hi" }),
    ).resolves.toBeDefined();
  });

  it("works with no sink installed", async () => {
    await expect(
      measuredMessage("analyze", ok(), { model: "gpt-6-sol", input: "hi" }),
    ).resolves.toBeDefined();
  });
});
