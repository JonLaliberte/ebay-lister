import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("drizzle-orm/mysql2/migrator", () => ({ migrate: vi.fn(async () => {}) }));
vi.mock("@/lib/server/db", () => ({ getDb: vi.fn(() => ({})), pingDb: vi.fn() }));

import { migrate } from "drizzle-orm/mysql2/migrator";
import { pingDb } from "@/lib/server/db";
import { runMigrations } from "@/lib/server/migrate";

// What mysql2 throws, wrapped the way Drizzle wraps it.
function wrapped(code: string) {
  const cause = Object.assign(new Error(`connect ${code} 172.19.0.2:3306`), { code });
  return Object.assign(new Error("Failed query: select 1"), { cause });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.mocked(pingDb).mockReset();
  vi.mocked(migrate).mockClear();
});

it("waits out refused connections, then migrates", async () => {
  vi.mocked(pingDb)
    .mockRejectedValueOnce(wrapped("ECONNREFUSED"))
    .mockRejectedValueOnce(wrapped("ECONNREFUSED"))
    .mockResolvedValueOnce(undefined);
  const done = runMigrations();
  await vi.advanceTimersByTimeAsync(1000);
  expect(migrate).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  await done;
  expect(pingDb).toHaveBeenCalledTimes(3);
  expect(migrate).toHaveBeenCalledTimes(1);
  expect(console.warn).toHaveBeenCalledWith("[db] attempt 1: ECONNREFUSED; retrying in 1 s");
  expect(console.warn).toHaveBeenCalledWith("[db] attempt 2: ECONNREFUSED; retrying in 2 s");
});

it("gives up after LISTER_DB_WAIT_SECONDS without migrating", async () => {
  vi.stubEnv("LISTER_DB_WAIT_SECONDS", "20");
  vi.mocked(pingDb).mockRejectedValue(wrapped("ECONNREFUSED"));
  const done = runMigrations();
  const outcome = expect(done).rejects.toThrow("Failed query");
  await vi.advanceTimersByTimeAsync(20_000);
  await outcome;
  // 1 + 2 + 4 + 5 + 5 + 3 (capped at the deadline) = 20 s: seven attempts.
  expect(pingDb).toHaveBeenCalledTimes(7);
  expect(migrate).not.toHaveBeenCalled();
  expect(console.error).toHaveBeenCalledWith("[db] attempt 7: ECONNREFUSED; gave up after 20 s");
});

it("waits 90 s by default", async () => {
  vi.mocked(pingDb).mockRejectedValue(wrapped("ETIMEDOUT"));
  const done = runMigrations();
  const outcome = expect(done).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(89_000);
  expect(console.error).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  await outcome;
});

it("fails at once on an error that isn't a connection failure", async () => {
  const denied = Object.assign(new Error("Access denied for user 'lister'"), {
    code: "ER_ACCESS_DENIED_ERROR",
  });
  vi.mocked(pingDb).mockRejectedValue(denied);
  await expect(runMigrations()).rejects.toBe(denied);
  expect(pingDb).toHaveBeenCalledTimes(1);
  expect(migrate).not.toHaveBeenCalled();
});

it("does not retry a failing migration", async () => {
  vi.mocked(pingDb).mockResolvedValue(undefined);
  vi.mocked(migrate).mockRejectedValueOnce(wrapped("PROTOCOL_CONNECTION_LOST"));
  await expect(runMigrations()).rejects.toThrow("Failed query");
  expect(migrate).toHaveBeenCalledTimes(1);
  expect(pingDb).toHaveBeenCalledTimes(1);
});
