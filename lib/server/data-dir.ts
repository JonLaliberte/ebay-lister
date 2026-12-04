import { mkdirSync } from "node:fs";
import path from "node:path";

// Photo files live under DATA_DIR: the mounted volume in production (/data),
// ./data in local dev. Everything else is in the database. Returns an
// absolute path and creates the directory if it is missing.
export function dataDir(...parts: string[]): string {
  const dir = path.join(path.resolve(process.env.DATA_DIR || "data"), ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}
