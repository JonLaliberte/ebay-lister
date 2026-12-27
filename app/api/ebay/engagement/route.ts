import { eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { engagementResponse } from "@/lib/ebay/engagement";
import { loadConnection } from "@/lib/ebay/session";
import { getDb } from "@/lib/server/db";
import { items } from "@/lib/server/schema";

export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;

  const conn = await loadConnection();
  if (!conn) return NextResponse.json({ reconnect: false, listings: {} });
  const rows = await getDb()
    .select({ id: items.ebayListingId, sku: items.sku })
    .from(items)
    .where(eq(items.stage, "posted"));
  const posted = new Map<string, string>();
  for (const { id, sku } of rows) {
    if (id && /^Personal-\d+$/.test(sku)) posted.set(id, sku);
  }
  if (!posted.size)
    return NextResponse.json({ reconnect: false, listings: {} });
  return NextResponse.json(await engagementResponse(conn, posted));
}
