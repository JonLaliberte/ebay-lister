import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";

const { exchangeCode } = vi.hoisted(() => ({
  exchangeCode: vi.fn(async (_code: string) => ({
    access_token: "AT",
    expires_in: 7200,
    refresh_token: "REFRESH-FROM-EBAY",
    refresh_token_expires_in: 47304000,
  })),
}));
vi.mock("@/lib/ebay/oauth", () => ({
  exchangeCode,
  refreshAccessToken: vi.fn(async () => ({ access_token: "AT", expires_in: 7200 })),
}));

describe.skipIf(!hasTestDb)("eBay routes use the stored connection", () => {
  useTestDatabase();

  beforeEach(async () => {
    vi.stubEnv("SESSION_SECRET", "x".repeat(64));
    vi.stubEnv("EBAY_CLIENT_ID", "id");
    vi.stubEnv("EBAY_CLIENT_SECRET", "secret");
    vi.stubEnv("EBAY_RU_NAME", "ru");
    exchangeCode.mockClear();
    await resetTables();
  });

  it("the OAuth callback saves the connection on the server, not in a cookie", async () => {
    const { GET } = await import("@/app/api/ebay/callback/route");
    const res = await GET(
      new NextRequest("http://x/api/ebay/callback?code=C1&state=S1", {
        headers: { cookie: "ebay_oauth_state=S1", "cf-connecting-ip": "9.0.0.1" },
      }),
    );
    expect(res.headers.get("location")).toContain("ebay=connected");
    expect(res.cookies.get("ebay_conn")).toBeUndefined();
    const { loadConnection } = await import("@/lib/ebay/session");
    expect((await loadConnection())?.refreshToken).toBe("REFRESH-FROM-EBAY");
  });

  it("the callback refuses a state mismatch and saves nothing", async () => {
    const { GET } = await import("@/app/api/ebay/callback/route");
    const res = await GET(
      new NextRequest("http://x/api/ebay/callback?code=C1&state=EVIL", {
        headers: { cookie: "ebay_oauth_state=S1", "cf-connecting-ip": "9.0.0.2" },
      }),
    );
    expect(res.headers.get("location")).toContain("State+mismatch");
    expect(exchangeCode).not.toHaveBeenCalled();
    const { loadConnection } = await import("@/lib/ebay/session");
    expect(await loadConnection()).toBeNull();
  });

  it("the manual connect route saves the pasted code's connection", async () => {
    const { POST } = await import("@/app/api/ebay/connect/route");
    const res = await POST(
      new NextRequest("http://x/api/ebay/connect", {
        method: "POST",
        headers: { "cf-connecting-ip": "9.0.0.3" },
        body: JSON.stringify({ url: "https://auth2.ebay.com/x?code=v%5E1.CODE" }),
      }),
    );
    expect(await res.json()).toEqual({ ok: true });
    expect(exchangeCode).toHaveBeenCalledWith("v^1.CODE");
    expect(res.cookies.get("ebay_conn")).toBeUndefined();
    const { loadConnection } = await import("@/lib/ebay/session");
    expect((await loadConnection())?.refreshToken).toBe("REFRESH-FROM-EBAY");
  });

  it("status reports the stored connection to every device", async () => {
    const { GET } = await import("@/app/api/ebay/status/route");
    const probe = () =>
      GET(new NextRequest("http://x/api/ebay/status", { headers: { "cf-connecting-ip": "9.0.0.4" } }));
    expect(await (await probe()).json()).toEqual({ configured: true, connected: false });
    const s = await import("@/lib/ebay/session");
    await s.saveConnection(s.connectionFromToken("R", 3600));
    // No cookie on this request: the connection comes from the database.
    expect(await (await probe()).json()).toEqual({ configured: true, connected: true });
  });

  it("disconnect deletes the stored connection", async () => {
    const s = await import("@/lib/ebay/session");
    await s.saveConnection(s.connectionFromToken("R", 3600));
    const { POST } = await import("@/app/api/ebay/disconnect/route");
    const res = await POST(
      new NextRequest("http://x/api/ebay/disconnect", {
        method: "POST",
        headers: { "cf-connecting-ip": "9.0.0.5" },
      }),
    );
    expect(await res.json()).toEqual({ ok: true });
    expect(await s.loadConnection()).toBeNull();
  });
});
