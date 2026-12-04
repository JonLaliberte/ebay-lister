import { beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";

const { refresh } = vi.hoisted(() => ({
  refresh: vi.fn(async (_refreshToken: string) => ({
    access_token: "AT",
    expires_in: 7200,
  })),
}));
vi.mock("@/lib/ebay/oauth", () => ({ refreshAccessToken: refresh }));

describe.skipIf(!hasTestDb)("eBay connection storage", () => {
  useTestDatabase();

  beforeEach(async () => {
    vi.stubEnv("SESSION_SECRET", "x".repeat(64));
    refresh.mockClear();
    await resetTables();
    vi.resetModules(); // fresh token cache per test
  });

  it("stores the connection encrypted, in one row", async () => {
    const s = await import("@/lib/ebay/session");
    await s.saveConnection(s.connectionFromToken("REFRESH-123", 3600));
    expect((await s.loadConnection())?.refreshToken).toBe("REFRESH-123");
    const { getDb } = await import("@/lib/server/db");
    const [rows] = (await getDb().execute(
      sql`SELECT id, sealed FROM ebay_connection`,
    )) as unknown as [{ id: number; sealed: string }[]];
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(1);
    expect(rows[0].sealed).not.toContain("REFRESH-123");
  });

  it("reads as not connected when nothing is stored", async () => {
    const s = await import("@/lib/ebay/session");
    expect(await s.loadConnection()).toBeNull();
    expect(await s.getAccessToken()).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("replaces the connection on reconnect instead of adding rows", async () => {
    const s = await import("@/lib/ebay/session");
    await s.saveConnection(s.connectionFromToken("A", 3600));
    await s.saveConnection(s.connectionFromToken("B", 3600));
    expect((await s.loadConnection())?.refreshToken).toBe("B");
    const { getDb } = await import("@/lib/server/db");
    const [rows] = (await getDb().execute(
      sql`SELECT COUNT(*) AS n FROM ebay_connection`,
    )) as unknown as [{ n: number }[]];
    expect(Number(rows[0].n)).toBe(1);
  });

  it("clears the connection", async () => {
    const s = await import("@/lib/ebay/session");
    await s.saveConnection(s.connectionFromToken("R", 3600));
    await s.clearConnection();
    expect(await s.loadConnection()).toBeNull();
    expect(await s.getAccessToken()).toBeNull();
  });

  it("caches access tokens between calls", async () => {
    const s = await import("@/lib/ebay/session");
    await s.saveConnection(s.connectionFromToken("R", 3600));
    expect(await s.getAccessToken()).toBe("AT");
    expect(await s.getAccessToken()).toBe("AT");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith("R");
  });

  it("mints a token for the new account after reconnecting", async () => {
    const s = await import("@/lib/ebay/session");
    await s.saveConnection(s.connectionFromToken("OLD", 3600));
    await s.getAccessToken();
    await s.saveConnection(s.connectionFromToken("NEW", 3600));
    await s.getAccessToken();
    expect(refresh.mock.calls.map((c) => c[0])).toEqual(["OLD", "NEW"]);
  });

  it("treats an expired refresh token as disconnected", async () => {
    const s = await import("@/lib/ebay/session");
    await s.saveConnection(s.connectionFromToken("R", -1));
    expect(await s.loadConnection()).toBeNull();
  });

  it("treats a connection sealed with a different SESSION_SECRET as disconnected", async () => {
    const s = await import("@/lib/ebay/session");
    await s.saveConnection(s.connectionFromToken("R", 3600));
    vi.stubEnv("SESSION_SECRET", "y".repeat(64));
    vi.resetModules();
    const s2 = await import("@/lib/ebay/session");
    expect(await s2.loadConnection()).toBeNull();
    expect(await s2.getAccessToken()).toBeNull();
  });

  // post_item waits a fixed 5 minutes while eBay is disconnected; connecting
  // must wake the waiting posts instead of leaving them to that timer.
  it("wakes posts waiting for eBay when the account is connected", async () => {
    const s = await import("@/lib/ebay/session");
    const { enqueue } = await import("@/lib/server/queue");
    const { getDb } = await import("@/lib/server/db");
    const { jobs } = await import("@/lib/server/schema");
    const { eq } = await import("drizzle-orm");
    const later = new Date(Date.now() + 5 * 60_000);
    const post = await enqueue("post_item", "item-1", 0, later);
    const write = await enqueue("write_item", "item-2", 0, later);
    const donePost = await enqueue("post_item", "item-3", 0, later);
    await getDb().update(jobs).set({ state: "done" }).where(eq(jobs.id, donePost));

    const before = Date.now();
    await s.saveConnection(s.connectionFromToken("R", 3600));

    const runAfter = async (id: string) =>
      (await getDb().select().from(jobs).where(eq(jobs.id, id)))[0].runAfter.getTime();
    expect(await runAfter(post)).toBeLessThanOrEqual(Date.now());
    expect(await runAfter(post)).toBeGreaterThanOrEqual(before - 1000);
    expect(await runAfter(write)).toBe(later.getTime());
    expect(await runAfter(donePost)).toBe(later.getTime());
  });
});
