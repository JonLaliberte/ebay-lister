import { AsyncLocalStorage } from "node:async_hooks";
const deadlines = new AsyncLocalStorage<number>();
export function withDeadline<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  return deadlines.run(
    Math.min(deadlines.getStore() ?? Infinity, Date.now() + ms),
    fn,
  );
}
export function remainingTime(cap = 30_000): number {
  const ms = Math.min(cap, (deadlines.getStore() ?? Infinity) - Date.now());
  if (ms < 100)
    throw new Error(
      "This operation reached its time limit. Your draft is saved; retry the unfinished step.",
    );
  return ms;
}
export async function boundedFetch(
  input: string | URL | Request,
  init: RequestInit = {},
): Promise<Response> {
  const timeout = AbortSignal.timeout(remainingTime());
  return fetch(input, {
    ...init,
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
  });
}

// ── Transient failure classification ─────────────────────────────────────────
// Shared by the eBay call sites (and mirrored for OpenAI in lib/openai.ts):
// a rate limit, a 5xx, or a dropped/timed-out connection is worth retrying —
// nothing about the request will be different next time — while anything else
// (bad input, not found, a real validation problem) is permanent.

export function isTransientHttpStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function field(e: unknown, key: string): unknown {
  return e && typeof e === "object" ? (e as Record<string, unknown>)[key] : undefined;
}

// AbortSignal.timeout() (used by boundedFetch) rejects with a DOMException
// named "TimeoutError" — not "AbortError", which is reserved for a manual
// abort() call — but callers may see either depending on where the abort
// originated, so both are treated as transient here.
export function isNetworkOrTimeoutError(e: unknown): boolean {
  const name = field(e, "name");
  if (name === "AbortError" || name === "TimeoutError") return true;
  if (e instanceof TypeError && /fetch failed/i.test(e.message)) return true;
  const code = field(e, "code");
  return (
    typeof code === "string" &&
    ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN"].includes(code)
  );
}

// True when `e` carries a transient HTTP status (on an `error.status`
// property, as the eBay helpers below attach) or looks like a network/timeout
// failure.
export function isTransientFailure(e: unknown): boolean {
  const status = field(e, "status");
  if (typeof status === "number" && isTransientHttpStatus(status)) return true;
  return isNetworkOrTimeoutError(e);
}
