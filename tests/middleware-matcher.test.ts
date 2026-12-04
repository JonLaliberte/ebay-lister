import { afterEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { config, middleware } from "@/middleware";
import { ACCESS_COOKIE, issueAccessToken } from "@/lib/access";

// Middleware checks the access code on pages and the API and sets the CSP on
// pages. The upload routes stay out of it, clear of Next's 10 MB middleware
// body cap; they check the access code themselves.
const source = config.matcher[0];
const runsOn = (path: string) => new RegExp(`^${source}$`).test(path);

afterEach(() => vi.unstubAllEnvs());

it("does not run on the upload routes", () => {
  expect(runsOn("/api/uploads/u1/photos/p1")).toBe(false);
  expect(runsOn("/api/uploads/u1/complete")).toBe(false);
  // Starting an upload is a small JSON request; middleware checks it.
  expect(runsOn("/api/uploads")).toBe(true);
});

it("does not run on Next internals", () => {
  expect(runsOn("/_next/static/chunks/main.js")).toBe(false);
  expect(runsOn("/_next/image")).toBe(false);
  expect(runsOn("/favicon.ico")).toBe(false);
});

it("runs on pages and the rest of the API", () => {
  expect(runsOn("/")).toBe(true);
  expect(runsOn("/privacy")).toBe(true);
  expect(runsOn("/api/ebay/status")).toBe(true);
  expect(runsOn("/api/photos/p1/thumb")).toBe(true);
});

const get = (path: string, cookie?: string) =>
  new NextRequest(`http://localhost:3000${path}`, {
    headers: cookie ? { cookie: `${ACCESS_COOKIE}=${cookie}` } : {},
  });

it("shows the sign-in form in place of pages, and answers 401 on the API, without the access cookie", () => {
  vi.stubEnv("APP_SECRET", "correct horse");
  const page = middleware(get("/listings?status=ready"));
  expect(page.headers.get("x-middleware-rewrite")).toBe("http://localhost:3000/login?next=%2Flistings%3Fstatus%3Dready");
  expect(middleware(get("/api/state")).status).toBe(401);
  expect(middleware(get("/api/photos/p1/thumb")).status).toBe(401);
});

it("lets signed-in requests and the public pages through", () => {
  vi.stubEnv("APP_SECRET", "correct horse");
  const token = issueAccessToken();
  expect(middleware(get("/listings", token)).headers.get("content-security-policy")).toContain("nonce-");
  expect(middleware(get("/api/state", token)).status).toBe(200);
  for (const path of ["/login", "/privacy", "/api/health"]) expect(middleware(get(path)).status).toBe(200);
});
