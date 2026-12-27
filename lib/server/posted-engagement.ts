import { isPersonalSku } from "@/lib/sku";
import { eq } from "drizzle-orm";
import { engagementResponse, type Engagement } from "@/lib/ebay/engagement";
import { loadConnection } from "@/lib/ebay/session";
import { getDb } from "@/lib/server/db";
import { items } from "@/lib/server/schema";

export async function postedEngagement(): Promise<Engagement> {
  const conn = await loadConnection();
  if (!conn) return { reconnect: false, listings: {} };
  const rows = await getDb()
    .select({ id: items.ebayListingId, sku: items.sku })
    .from(items)
    .where(eq(items.stage, "posted"));
  const posted = new Map<string, string>();
  for (const { id, sku } of rows) {
    if (id && isPersonalSku(sku)) posted.set(id, sku);
  }
  if (!posted.size) return { reconnect: false, listings: {} };
  return engagementResponse(conn, posted);
}
