import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/access/route";
import { ACCESS_COOKIE, verifyAccessToken } from "@/lib/access";

beforeEach(() => vi.stubEnv("APP_SECRET", "correct horse"));
afterEach(() => vi.unstubAllEnvs());

const signIn = (code: string, ip: string, next = "/listings") =>
  POST(
    new NextRequest("http://lister.test/api/access", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "http://lister.test",
        "sec-fetch-site": "same-origin",
        "cf-connecting-ip": ip,
      },
      body: new URLSearchParams({ code, next }).toString(),
    }),
  );

it("sets the sign-in cookie for the right code and returns to the page", async () => {
  const res = await signIn("correct horse", "9.9.9.1");
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe("/listings");
  expect(verifyAccessToken(res.cookies.get(ACCESS_COOKIE)?.value)).toBe(true);
  expect(res.cookies.get(ACCESS_COOKIE)?.httpOnly).toBe(true);
});

it("sends a wrong code back to the form without a cookie", async () => {
  const res = await signIn("nope", "9.9.9.2", "https://evil.test");
  expect(res.headers.get("location")).toBe("/login?error=wrong&next=%2F");
  expect(res.cookies.get(ACCESS_COOKIE)).toBeUndefined();
});

it("caps wrong codes server-wide, even when each try claims a new address", async () => {
  // One wrong try above (the per-client limit doesn't apply across addresses).
  for (let i = 0; i < 29; i++) await signIn("nope", `10.1.0.${i}`);
  const res = await signIn("correct horse", "10.2.0.1");
  expect(res.headers.get("location")).toContain("error=busy");
  expect(res.cookies.get(ACCESS_COOKIE)).toBeUndefined();
});

it("skips the code and sets no cookie when ACCESS_CODE_DISABLED is on", async () => {
  vi.stubEnv("ACCESS_CODE_DISABLED", "true");
  const res = await signIn("anything", "9.9.9.200");
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe("/listings");
  expect(res.cookies.get(ACCESS_COOKIE)).toBeUndefined();
});
