import mysql from "mysql2/promise";
import { sql } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import * as schema from "./schema";

export type Db = MySql2Database<typeof schema>;

// One pool per process, kept on globalThis so Next dev reloads (and tests that
// reset modules) reuse it instead of leaking connections. Rebuilt when
// DATABASE_URL changes (each DB test file points at its own database).
const g = globalThis as unknown as {
  __listerDb?: { url: string; pool: mysql.Pool; db: Db };
};

export function getDb(): Db {
  const url = process.env.DATABASE_URL;
  if (!url)
    throw new Error(
      "DATABASE_URL is not set. Locally run `docker compose up -d db` and copy it from .env.example; in production use compose.production.yaml or supply your database URL.",
    );
  if (g.__listerDb?.url !== url) {
    const old = g.__listerDb?.pool;
    if (old) void old.end().catch(() => {});
    const pool = mysql.createPool({
      uri: url,
      // 11 job slots (worker CONCURRENCY summed) + HTTP requests + the
      // second connection PauseQueueError handling takes to pause the queue.
      connectionLimit: 16,
      // Fail fast when the database is down or unreachable, so the health
      // check answers 503 instead of hanging.
      connectTimeout: 3000,
      // Dates cross the wire as UTC.
      timezone: "Z",
    });
    g.__listerDb = {
      url,
      pool,
      db: drizzle({ client: pool, schema, mode: "default" }),
    };
  }
  return g.__listerDb.db;
}

/** Resolves when the database answers a trivial query; rejects otherwise. */
export async function pingDb(): Promise<void> {
  await getDb().execute(sql`SELECT 1`);
}
