import crypto from "node:crypto";
import mysql from "mysql2/promise";
import { afterAll, beforeAll } from "vitest";

// DB tests run only when TEST_DATABASE_URL points at a MariaDB server
// (`npm run test:db` locally, always in CI). Its credentials must be allowed
// to create and drop databases.
export const hasTestDb = Boolean(process.env.TEST_DATABASE_URL);

// Gives the calling test file its own throwaway database (Vitest runs files
// in parallel), migrated to the current schema. Call inside a describe().
export function useTestDatabase(): void {
  const name = `lister_test_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  let admin: mysql.Connection | undefined;
  beforeAll(async () => {
    admin = await mysql.createConnection({ uri: process.env.TEST_DATABASE_URL! });
    await admin.query(`CREATE DATABASE \`${name}\``);
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.pathname = `/${name}`;
    process.env.DATABASE_URL = url.toString();
    const { runMigrations } = await import("@/lib/server/migrate");
    await runMigrations();
  }, 30_000); // Creating and migrating a database can outlast Vitest's 10 s default on a busy shared CI runner.
  afterAll(async () => {
    await admin?.query(`DROP DATABASE IF EXISTS \`${name}\``);
    await admin?.end();
  });
}

// Empties every table in lib/server/schema.ts. Tables are found from the
// module's exports, so tables added later are covered without editing this.
export async function resetTables(): Promise<void> {
  const { is } = await import("drizzle-orm");
  const { MySqlTable } = await import("drizzle-orm/mysql-core");
  const schema = await import("@/lib/server/schema");
  const { getDb } = await import("@/lib/server/db");
  const db = getDb();
  for (const table of Object.values(schema)) {
    if (is(table, MySqlTable)) await db.delete(table);
  }
}
