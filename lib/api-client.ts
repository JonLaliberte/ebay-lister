"use client";

// Thin JSON wrappers for the app's own API routes. The sign-in cookie
// (lib/access.ts) goes along automatically.

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public body: Record<string, unknown>,
  ) {
    super(message);
  }
}

// When the sign-in has expired (or the access code changed), reload: the
// page request then goes to /login. Other 401s (eBay not connected) pass.
export function watchAccess(res: Response): Response {
  if (res.status === 401)
    void res
      .clone()
      .json()
      .then((b) => {
        if (b?.code === "ACCESS_REQUIRED") window.location.reload();
      })
      .catch(() => {});
  return res;
}

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  return watchAccess(
    await fetch(path, {
      method,
      cache: "no-store",
      headers:
        body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
}

export function apiPost(path: string, body: unknown = {}): Promise<Response> {
  return send("POST", path, body);
}

export function apiPatch(path: string, body: unknown): Promise<Response> {
  return send("PATCH", path, body);
}

export function apiPut(path: string, body: unknown): Promise<Response> {
  return send("PUT", path, body);
}

export function apiDelete(path: string): Promise<Response> {
  return send("DELETE", path);
}

// Parse a JSON reply. A body that is not a JSON object (a proxy's HTML error
// page, an empty reply) reads as {} so callers only deal with one shape.
export async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

// Await a request and return its JSON body. A non-2xx reply or `ok: false`
// throws an ApiError carrying the server's `error` text (or `fallback`), the
// status and the parsed body (for 409 codes and 422 issues).
export async function apiJson<T = Record<string, unknown>>(
  request: Promise<Response>,
  fallback: string,
): Promise<T> {
  const res = await request;
  const body = await readJson(res);
  if (!res.ok || body.ok === false) {
    const message =
      typeof body.error === "string" && body.error ? body.error : fallback;
    throw new ApiError(message, res.status, body);
  }
  return body as T;
}
