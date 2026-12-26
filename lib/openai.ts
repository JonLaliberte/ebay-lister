import OpenAI, { APIConnectionError, APIConnectionTimeoutError } from "openai";
import type { ReasoningEffort } from "openai/resources/shared";
import { isNetworkOrTimeoutError, isTransientHttpStatus } from "@/lib/network";

let client: OpenAI | null = null;

export function getClient(): OpenAI {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "OPENAI_API_KEY is not set. Add it to the server's environment (.env.production, or .env.local for local dev)."
    );
  }
  if (!client) {
    client = new OpenAI({ apiKey });
  }
  return client;
}

// Mirrors _load_model_json() in the Python script: strip code fences, then fall
// back to grabbing the outermost {...} block.
export function parseModelJson<T = unknown>(raw: string): T {
  let text = (raw || "").trim();
  text = text.replace(/^```(?:json)?\s*/gm, "").replace(/\s*```$/gm, "");
  try {
    return JSON.parse(text) as T;
  } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (match) {
      return JSON.parse(match[0]) as T;
    }
    throw new Error("Model did not return valid JSON.");
  }
}

// Strict structured output — the response is guaranteed to match `schema`.
// Every object in the schema must list all its properties as required and set
// additionalProperties: false (lib/ai-schema.ts and PHOTO_FACT_SCHEMA do).
export function jsonFormat(name: string, schema: Record<string, unknown>) {
  return {
    format: { type: "json_schema" as const, name, schema, strict: true },
  };
}

// Reasoning tokens count against max_output_tokens, so each call's budget is
// its visible output plus headroom for thinking. gpt-6-astra has no "none"
// effort; its floor is "low".
const REASONING_HEADROOM: Record<string, number> = {
  none: 0,
  minimal: 2_000,
  low: 4_000,
  medium: 12_000,
  high: 24_000,
};

export function reasoningParams(
  model: string,
  effort: Exclude<ReasoningEffort, null>,
  visibleTokens: number,
) {
  const e = effort === "none" && /^gpt-6(?:\.3)?-astra/.test(model) ? "low" : effort;
  return {
    reasoning: { effort: e },
    max_output_tokens: visibleTokens + (REASONING_HEADROOM[e] ?? 24_000),
  };
}

// ── Account-level OpenAI failures ────────────────────────────────────────────
// A bad/missing key, missing model access, or exhausted credits makes EVERY
// call fail, so retrying or degrading is pointless — it just surfaces a vague
// error. Detect these and throw a typed error so routes can show the real cause.
export class OpenAIAuthError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "OpenAIAuthError";
    this.status = status;
  }
}

export function openaiAuthError(e: unknown): OpenAIAuthError | null {
  const status =
    e && typeof e === "object" && "status" in e
      ? Number((e as { status?: number }).status)
      : undefined;
  const message =
    e && typeof e === "object" && "message" in e
      ? String((e as { message?: unknown }).message ?? "")
      : "";
  const code =
    e && typeof e === "object" && "code" in e
      ? String((e as { code?: unknown }).code ?? "")
      : "";
  if (status === 401)
    return new OpenAIAuthError(
      "OpenAI rejected your API key (401). Check that OPENAI_API_KEY is set correctly in your environment variables.",
      401
    );
  if (status === 403)
    return new OpenAIAuthError(
      "Your OpenAI API key isn't permitted to use this model (403). Check the project's model access in the OpenAI dashboard.",
      403
    );
  // A 429 is normally a retryable rate limit — except insufficient_quota,
  // which means the account is out of credit.
  if (
    code === "insufficient_quota" ||
    status === 402 ||
    /insufficient_quota|exceeded your current quota|billing|payment/i.test(message)
  )
    return new OpenAIAuthError(
      "Your OpenAI account can't cover this request — add credits/billing in the OpenAI dashboard, then try again.",
      402
    );
  return null;
}

// ── Transient OpenAI failures ────────────────────────────────────────────────
// A rate limit (429), a 5xx, or a dropped/timed-out connection is worth
// retrying — the request itself wasn't the problem. Callers should check
// openaiAuthError() first: insufficient_quota surfaces as a 429 too, and that
// one is NOT retryable (see openaiAuthError above).
export function openaiTransientStatus(e: unknown): 429 | 503 | null {
  if (e instanceof APIConnectionError || e instanceof APIConnectionTimeoutError) return 503;
  if (isNetworkOrTimeoutError(e)) return 503;
  const status =
    e && typeof e === "object" && "status" in e
      ? Number((e as { status?: unknown }).status)
      : undefined;
  if (status === 429) return 429;
  if (typeof status === "number" && isTransientHttpStatus(status)) return 503;
  return null;
}
