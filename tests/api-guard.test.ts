import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { guardApiRequest, guardMutationOrigin, rateLimitRequest } from "@/lib/api-guard";
import { ACCESS_COOKIE, issueAccessToken, safeNext, verifyAccessToken } from "@/lib/access";

// The access code (APP_SECRET) is the login; mutations also check browser origin.
// Without APP_SECRET outside production (as here) the app is open.
const req = (ip: string, extra: Record<string, string> = {}) =>
  new NextRequest("http://x/api/items", {
    method: "POST",
    headers: { "cf-connecting-ip": ip, ...extra },
  });

afterEach(() => vi.unstubAllEnvs());

it("blocks cross-origin browser mutations, including opaque and missing origins", () => {
  vi.stubEnv("APP_URL", "https://lister.test");
  for (const headers of [
    { origin: "https://attacker.test" },
    { origin: "null" },
    { "sec-fetch-site": "cross-site" },
    { origin: "https://lister.test", "sec-fetch-site": "same-site" },
  ] as Record<string, string>[]) expect(guardApiRequest(req("origin-test", headers))?.status).toBe(403);
});

it("uses the public APP_URL behind a proxy and accepts same-origin uploads", () => {
  vi.stubEnv("APP_URL", "https://lister.test");
  expect(guardApiRequest(req("origin-ok", { origin: "https://lister.test", "sec-fetch-site": "same-origin" }))).toBeNull();
});

it.each(["http://127.0.0.1:3000", "http://192.168.1.20:3000", "http://[::1]:3000"])(
  "accepts the address serving the page at %s even with a different APP_URL",
  (origin) => {
    vi.stubEnv("APP_URL", "http://localhost:3000");
    // Next can construct req.url using its bind address, not the incoming Host.
    expect(guardApiRequest(new NextRequest("http://0.0.0.0:3000/api/items", {
      method: "POST", headers: { origin, host: new URL(origin).host, "sec-fetch-site": "same-origin" },
    }))).toBeNull();
  },
);

it("checks the complete origin, and never treats forwarded-host as an allowlist", () => {
  vi.stubEnv("APP_URL", "http://localhost:3000");
  for (const origin of ["http://192.168.1.20:3001", "https://192.168.1.20:3000", "http://attacker.test:3000"]) {
    expect(guardApiRequest(new NextRequest("http://0.0.0.0:3000/api/items", {
      method: "POST", headers: { origin, host: "192.168.1.20:3000", "x-forwarded-host": new URL(origin).host },
    }))?.status).toBe(403);
  }
});

it("falls back to the request URL when no Host is available", () => {
  vi.stubEnv("APP_URL", "http://localhost:3000");
  expect(guardApiRequest(new NextRequest("http://192.168.1.20:3000/api/items", {
    method: "POST", headers: { origin: "http://192.168.1.20:3000" },
  }))).toBeNull();
});

it("does not block the cross-site OAuth callback GET", () => {
  expect(guardApiRequest(new NextRequest("https://lister.test/api/ebay/callback", {
    headers: { origin: "https://ebay.com", "sec-fetch-site": "cross-site" },
  }))).toBeNull();
});

it("refuses every request in production when no APP_SECRET is set", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("APP_SECRET", "");
  const res = guardApiRequest(req("1.1.1.1"));
  expect(res?.status).toBe(503);
  expect((await res?.json()).code).toBe("ACCESS_UNCONFIGURED");
});

describe("access code", () => {
  const withCookie = (value: string, method = "POST") =>
    new NextRequest("http://x/api/items", {
      method,
      headers: { "cf-connecting-ip": "1.1.1.3", cookie: `${ACCESS_COOKIE}=${value}` },
    });

  it("requires a valid sign-in cookie on reads and writes once APP_SECRET is set", async () => {
    vi.stubEnv("APP_SECRET", "correct horse");
    const res = guardApiRequest(req("1.1.1.2"));
    expect(res?.status).toBe(401);
    expect((await res?.json()).code).toBe("ACCESS_REQUIRED");
    expect(guardMutationOrigin(withCookie("garbage", "GET"))?.status).toBe(401);
    expect(guardApiRequest(withCookie(issueAccessToken()))).toBeNull();
    expect(guardMutationOrigin(withCookie(issueAccessToken(), "PUT"))).toBeNull();
  });

  it("ignores a leftover x-app-secret header", () => {
    vi.stubEnv("APP_SECRET", "correct horse");
    expect(guardApiRequest(req("1.1.1.4", { "x-app-secret": "correct horse" }))?.status).toBe(401);
  });

  it("rejects expired, tampered and other-secret cookies", () => {
    vi.stubEnv("APP_SECRET", "correct horse");
    const token = issueAccessToken();
    expect(verifyAccessToken(token)).toBe(true);
    expect(verifyAccessToken(token, Date.now() + 181 * 24 * 3600 * 1000)).toBe(false);
    const [exp, sig] = token.split(".");
    expect(verifyAccessToken(`${Number(exp) + 1}.${sig}`)).toBe(false);
    vi.stubEnv("APP_SECRET", "a new code");
    expect(verifyAccessToken(token)).toBe(false);
  });

  it("only sends you back to a path on this site after signing in", () => {
    expect(safeNext("/listings?status=ready")).toBe("/listings?status=ready");
    for (const bad of ["https://evil.test", "//evil.test", "/\\evil.test", "/\t/evil.test", "/.//evil.test", "///evil.test", undefined, 42])
      expect(safeNext(bad)).toBe("/");
  });
});

it("allows 600 requests a minute per client, then answers 429", async () => {
  for (let i = 0; i < 600; i++) expect(guardApiRequest(req("2.2.2.2"))).toBeNull();
  const limited = guardApiRequest(req("2.2.2.2"));
  expect(limited?.status).toBe(429);
  expect(await limited?.json()).toEqual({
    ok: false,
    error: "Too many requests — wait a minute and try again.",
  });
  // Another client is unaffected.
  expect(guardApiRequest(req("3.3.3.3"))).toBeNull();
});

it("keys the limit on cf-connecting-ip, not on a spoofable x-forwarded-for", () => {
  for (let i = 0; i < 600; i++)
    guardApiRequest(req("4.4.4.4", { "x-forwarded-for": `10.0.0.${i % 250}` }));
  expect(
    guardApiRequest(req("4.4.4.4", { "x-forwarded-for": "10.9.9.9" }))?.status,
  ).toBe(429);
});

it("falls back to x-forwarded-for when Cloudflare's header is absent", () => {
  const plain = (xff: string) =>
    new NextRequest("http://x/api/items", {
      method: "POST",
      headers: { "x-forwarded-for": `${xff}, 172.16.0.1` },
    });
  for (let i = 0; i < 600; i++) guardApiRequest(plain("5.5.5.5"));
  expect(guardApiRequest(plain("5.5.5.5"))?.status).toBe(429);
  expect(guardApiRequest(plain("6.6.6.6"))).toBeNull();
});

it("rateLimitRequest shares the same limit", () => {
  for (let i = 0; i < 600; i++) expect(rateLimitRequest(req("7.7.7.7"))).toBeNull();
  expect(rateLimitRequest(req("7.7.7.7"))?.status).toBe(429);
});

describe("ACCESS_CODE_DISABLED", () => {
  it("lets requests through without a cookie, even in production with no APP_SECRET", () => {
    vi.stubEnv("ACCESS_CODE_DISABLED", "true");
    vi.stubEnv("APP_SECRET", "correct horse");
    expect(guardApiRequest(req("8.8.8.1"))).toBeNull();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_SECRET", "");
    expect(guardMutationOrigin(req("8.8.8.1"))).toBeNull();
  });

  it("still checks the origin on mutations", () => {
    vi.stubEnv("ACCESS_CODE_DISABLED", "true");
    expect(guardApiRequest(req("8.8.8.2", { origin: "https://attacker.test" }))?.status).toBe(403);
  });

  it.each(["", "false", "0", "yes"])("keeps the access code required when set to %j", (value) => {
    vi.stubEnv("ACCESS_CODE_DISABLED", value);
    vi.stubEnv("APP_SECRET", "correct horse");
    expect(guardApiRequest(req("8.8.8.3"))?.status).toBe(401);
  });
});
