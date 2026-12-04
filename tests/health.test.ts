import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { hasTestDb, useTestDatabase } from "./helpers/db";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "lister-health-"));
  process.env.DATA_DIR = dir;
  process.env.APP_VERSION = "sha-abc1234";
});

afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
  delete process.env.APP_VERSION;
});

describe.skipIf(!hasTestDb)("health with a database", () => {
  useTestDatabase();

  it("is healthy when the database answers and DATA_DIR is writable", async () => {
    const { GET } = await import("@/app/api/health/route");
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, version: "sha-abc1234" });
  });

  it("creates DATA_DIR on a fresh install instead of reporting it unhealthy", async () => {
    process.env.DATA_DIR = path.join(dir, "not-yet");
    const { GET } = await import("@/app/api/health/route");
    expect((await GET()).status).toBe(200);
  });

  // Root ignores file permissions, so this case can't be simulated as root.
  it.skipIf(process.getuid?.() === 0)(
    "is unhealthy when DATA_DIR can't be written (volume missing or wrong owner)",
    async () => {
      chmodSync(dir, 0o500);
      const { GET } = await import("@/app/api/health/route");
      const res = await GET();
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        ok: false,
        version: "sha-abc1234",
        reason: "DATA_DIR is not writable.",
      });
    },
  );
});

it("is unhealthy when the database is unreachable", async () => {
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "mysql://nobody:nothing@127.0.0.1:1/none";
  try {
    const { GET } = await import("@/app/api/health/route");
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      ok: false,
      version: "sha-abc1234",
      reason: "The database is unreachable.",
    });
  } finally {
    if (saved) process.env.DATABASE_URL = saved;
    else delete process.env.DATABASE_URL;
  }
});
