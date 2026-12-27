import { boundedFetch, withDeadline } from "@/lib/network";
import { ebayImport } from "./import";
import { tokenForConnection, type Connection } from "./session";

export type Counts = { watchers?: number; views?: number };
export type Engagement = {
  reconnect: boolean;
  listings: Record<string, Counts>;
};

// Analytics uses Pacific calendar days. Count the last 30 completed days,
// doing the subtraction on calendar dates to avoid DST boundary errors.
function dateRange(now: Date) {
  const today = now.toLocaleDateString("sv-SE", {
    timeZone: "America/Los_Angeles",
  });
  const day = (ago: number) =>
    new Date(Date.parse(today) - ago * 86400000)
      .toISOString()
      .slice(0, 10)
      .replaceAll("-", "");
  return `date_range:[${day(30)}..${day(1)}]`;
}

async function traffic(token: string, result: Engagement) {
  const ids = Object.keys(result.listings);
  const range = dateRange(new Date());
  for (let i = 0; i < ids.length; i += 200) {
    const batch = ids.slice(i, i + 200);
    const query = new URLSearchParams({
      dimension: "LISTING",
      metric: "LISTING_VIEWS_TOTAL",
      filter: `${range},listing_ids:{${batch.join("|")}}`,
    });
    const response = await boundedFetch(
      `https://api.ebay.com/sell/analytics/v1/traffic_report?${query}`,
      { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" },
    );
    if (response.status === 403) {
      result.reconnect = true;
      return;
    }
    if (!response.ok) throw new Error("Traffic report unavailable");
    const { records } = await response.json();
    for (const row of records ?? []) {
      const id = String(row.dimensionValues?.[0]?.value);
      const metric = row.metricValues?.[0];
      if (!batch.includes(id) || !metric?.applicable) continue;
      const count = metric.value;
      if (/^\d+$/.test(String(count)) && Number.isSafeInteger(Number(count)))
        result.listings[id].views = Number(count);
    }
  }
}

const hour = 3600000;
// One seller per app. Share even the pending request across tabs and devices.
// A new grant bypasses the old cache immediately.
let cache:
  | {
      key: string;
      posted: Map<string, string>;
      expires: number;
      data: Promise<Engagement>;
    }
  | undefined;

export function engagement(conn: Connection, posted: Map<string, string>) {
  const previous = cache;
  if (
    previous?.key === conn.refreshToken &&
    previous.expires > Date.now() &&
    previous.posted.size === posted.size &&
    [...posted].every(([id, sku]) => previous.posted.get(id) === sku)
  )
    return previous.data;
  const result: Engagement = { reconnect: !conn.analytics, listings: {} };
  const data = withDeadline(25000, async () => {
    const token = await tokenForConnection(conn);
    const active = await ebayImport(token).active(
      (id, sku) => posted.get(id) === sku,
    );
    for (const { id, watchers } of active) result.listings[id] = { watchers };
    if (conn.analytics) await traffic(token, result);
    return result;
  }).catch(() => {
    // Preserve watchers on an Analytics outage and back off even on errors.
    if (cache?.data === data) cache.expires = Date.now() + hour;
    return result;
  });
  cache = {
    key: conn.refreshToken,
    posted: new Map(posted),
    expires: Date.now() + 6 * hour,
    data,
  };
  return data;
}

export async function engagementResponse(
  conn: Connection,
  posted: Map<string, string>,
) {
  const pending = engagement(conn, posted);
  const result = await pending;
  const refreshIn =
    cache?.data === pending ? cache.expires - Date.now() : 60000;
  return { ...result, refreshIn };
}
