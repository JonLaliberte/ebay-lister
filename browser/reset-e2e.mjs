// Run by playwright.config.ts before the server starts: drop and recreate the
// e2e database and photo folder so every run starts empty. The server's
// startup migrations then create the tables.
import { rm } from "node:fs/promises";
import mysql from "mysql2/promise";

const url = new URL(process.env.DATABASE_URL ?? "");
const name = url.pathname.slice(1);
if (!/^lister_e2e\w*$/.test(name))
  throw new Error(`Refusing to reset "${name}": the e2e database name must start with lister_e2e.`);
const dataDir = process.env.DATA_DIR ?? "";
if (!dataDir.includes("lister-e2e"))
  throw new Error(`Refusing to delete "${dataDir}": the e2e DATA_DIR must contain lister-e2e.`);

url.pathname = "/";
const admin = await mysql.createConnection({ uri: url.toString() });
await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
await admin.query(`CREATE DATABASE \`${name}\``);
await admin.end();
await rm(dataDir, { recursive: true, force: true });
console.log(`[e2e] reset database ${name} and ${dataDir}`);
