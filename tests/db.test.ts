import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { hasTestDb, resetTables, useTestDatabase } from "./helpers/db";

// These need no database server, so they run in `npm test` too.
describe("getDb without a database", () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.DATABASE_URL;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = saved;
  });

  it("explains a missing DATABASE_URL", async () => {
    delete process.env.DATABASE_URL;
    const { getDb } = await import("@/lib/server/db");
    expect(() => getDb()).toThrow(/DATABASE_URL is not set/);
  });

  it("reuses one pool per URL and rebuilds it when DATABASE_URL changes", async () => {
    const { getDb } = await import("@/lib/server/db");
    process.env.DATABASE_URL = "mysql://u:p@127.0.0.1:1/one";
    const first = getDb();
    expect(getDb()).toBe(first);
    process.env.DATABASE_URL = "mysql://u:p@127.0.0.1:1/two";
    expect(getDb()).not.toBe(first);
  });

  it("pingDb gives up after the 3 s connect timeout when the server never answers", async () => {
    // Accepts TCP connections but never sends the MySQL handshake, like a
    // hung database.
    const sockets: net.Socket[] = [];
    const server = net.createServer((s) => sockets.push(s));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as net.AddressInfo;
    process.env.DATABASE_URL = `mysql://u:p@127.0.0.1:${port}/hung`;
    const { pingDb } = await import("@/lib/server/db");
    const started = Date.now();
    try {
      await expect(pingDb()).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(6000);
    } finally {
      sockets.forEach((s) => s.destroy());
      server.close();
    }
  }, 10_000);
});

describe("server startup (instrumentation.ts)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("does nothing in the Edge runtime", async () => {
    vi.stubEnv("NEXT_RUNTIME", "edge");
    vi.stubEnv("DATABASE_URL", "");
    const { register } = await import("@/instrumentation");
    await expect(register()).resolves.toBeUndefined();
  });

  it("runs migrations in Node.js, so a missing database exits at once", async () => {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("DATABASE_URL", "");
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { register } = await import("@/instrumentation");
      await register();
      expect(exit).toHaveBeenCalledWith(1);
      expect(String(error.mock.calls[0][1])).toMatch(/DATABASE_URL is not set/);
    } finally {
      exit.mockRestore();
      error.mockRestore();
    }
  });

  it("treats a refused connection as worth waiting for", async () => {
    vi.stubEnv("DATABASE_URL", "mysql://u:p@127.0.0.1:1/refused");
    vi.stubEnv("LISTER_DB_WAIT_SECONDS", "0");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { waitForDb } = await import("@/lib/server/migrate");
      await expect(waitForDb()).rejects.toThrow();
      expect(error).toHaveBeenCalledWith("[db] attempt 1: ECONNREFUSED; gave up after 0 s");
    } finally {
      error.mockRestore();
    }
  });
});

describe.skipIf(!hasTestDb)("database foundation", () => {
  useTestDatabase();

  it("migrations create every table", async () => {
    const { getDb } = await import("@/lib/server/db");
    const [rows] = (await getDb().execute(sql`SHOW TABLES`)) as unknown as [
      Record<string, string>[],
    ];
    const names = rows.map((r) => Object.values(r)[0]).sort();
    expect(names).toEqual([
      "__drizzle_migrations",
      "ai_usage",
      "deleted_items",
      "ebay_connection",
      "ebay_imports",
      "items",
      "jobs",
      "photos",
      "settings",
      "uploads",
    ]);
  });

  it("running migrations again is harmless", async () => {
    const { runMigrations } = await import("@/lib/server/migrate");
    await expect(runMigrations()).resolves.toBeUndefined();
  });

  it("pingDb succeeds", async () => {
    const { pingDb } = await import("@/lib/server/db");
    await expect(pingDb()).resolves.toBeUndefined();
  });

  it("round-trips millisecond UTC times, column defaults and large JSON text", async () => {
    const { getDb } = await import("@/lib/server/db");
    const { photos, items } = await import("@/lib/server/schema");
    const { toJson, fromJson } = await import("@/lib/server/json");
    const db = getDb();
    const at = new Date("2026-09-26T23:59:58.123Z");
    await db.insert(photos).values({
      id: "p1",
      uploadId: "u1",
      mediaType: "image/heic",
      createdAt: at,
      updatedAt: at,
    });
    const [photo] = await db.select().from(photos).where(eq(photos.id, "p1"));
    expect(photo.createdAt.toISOString()).toBe("2026-09-26T23:59:58.123Z");
    expect(photo.analysisSelected).toBe(true);
    expect(photo.position).toBe(0);
    expect(photo.itemId).toBeNull();

    const description = "x".repeat(200_000); // beyond TEXT's 64 KB
    await db.insert(items).values({
      id: "i1",
      sku: "Personal-0001",
      name: "Camera",
      stage: "grouped",
      listing: toJson({ title: "Camera", description }),
      createdAt: at,
      updatedAt: at,
    });
    const [item] = await db.select().from(items).where(eq(items.id, "i1"));
    const listing = fromJson<{ description: string }>(item.listing, { description: "" });
    expect(listing.description).toHaveLength(200_000);
    expect(item.locationNote).toBe("");
    expect(item.revision).toBe(0);
  });

  it("refuses a second item with the same SKU", async () => {
    const { getDb } = await import("@/lib/server/db");
    const { items } = await import("@/lib/server/schema");
    const now = new Date();
    const row = { sku: "Personal-0002", name: "A", stage: "grouped", createdAt: now, updatedAt: now };
    await getDb().insert(items).values({ id: "a", ...row });
    await expect(getDb().insert(items).values({ id: "b", ...row })).rejects.toThrow();
  });

  it("resetTables empties every table", async () => {
    const { getDb } = await import("@/lib/server/db");
    const s = await import("@/lib/server/schema");
    const db = getDb();
    const now = new Date();
    await db.insert(s.uploads).values({ id: "u9", state: "uploading", createdAt: now, updatedAt: now });
    await db.insert(s.photos).values({ id: "p9", uploadId: "u9", mediaType: "image/jpeg", createdAt: now, updatedAt: now });
    await db.insert(s.items).values({ id: "i9", sku: "Personal-0009", name: "X", stage: "grouped", createdAt: now, updatedAt: now });
    await db.insert(s.jobs).values({ id: "j9", kind: "write_item", subjectId: "i9", state: "queued", runAfter: now, createdAt: now, updatedAt: now });
    await db.insert(s.settings).values({ key: "next_sku_number", value: "10", updatedAt: now });
    await db.insert(s.deletedItems).values({ id: "i8", deletedAt: now });
    await db.insert(s.ebayConnection).values({ id: 1, sealed: "x", updatedAt: now });

    await resetTables();

    const [tables] = (await db.execute(sql`SHOW TABLES`)) as unknown as [Record<string, string>[]];
    for (const name of tables.map((r) => Object.values(r)[0])) {
      if (name === "__drizzle_migrations") continue;
      const [[{ n }]] = (await db.execute(
        sql.raw(`SELECT COUNT(*) AS n FROM \`${name}\``),
      )) as unknown as [[{ n: number }]];
      expect(Number(n), name).toBe(0);
    }
  });
});
