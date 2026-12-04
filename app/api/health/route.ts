import { promises as fs } from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { pingDb } from "@/lib/server/db";
import { dataDir } from "@/lib/server/data-dir";

export const dynamic = "force-dynamic";

const version = () => process.env.APP_VERSION || "dev";

function unhealthy(reason: string, e: unknown) {
  console.error("[health]", reason, e);
  return NextResponse.json({ ok: false, version: version(), reason }, { status: 503 });
}

// Docker's health check. Fails when the database doesn't answer
// or the photo folder can't be written, so a broken deploy shows up as an
// unhealthy container instead of uploads silently failing. Not rate-limited:
// it is called every 30 s and must never be throttled into a false failure.
export async function GET() {
  try {
    await pingDb();
  } catch (e) {
    return unhealthy("The database is unreachable.", e);
  }
  try {
    const dir = dataDir();
    await fs.mkdir(dir, { recursive: true });
    const probe = path.join(dir, `.health-${process.pid}`);
    await fs.writeFile(probe, String(Date.now()));
    await fs.rm(probe, { force: true });
  } catch (e) {
    return unhealthy("DATA_DIR is not writable.", e);
  }
  return NextResponse.json({ ok: true, version: version() });
}
