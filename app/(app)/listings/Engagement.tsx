"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { apiJson, apiPost } from "@/lib/api-client";
import type { Engagement } from "@/lib/ebay/engagement";
import type { ItemView } from "@/lib/types";

export function useEngagement(connected: boolean, items: ItemView[]) {
  const key =
    connected &&
    items
      .filter((i) => i.stage === "posted" && i.listingId)
      .map((i) => i.listingId + "/" + i.sku)
      .sort()
      .join(",");
  const [data, setData] = useState<Engagement>();
  useEffect(() => {
    if (!key) {
      setData(undefined);
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    let generation = 0;
    async function refresh() {
      const request = ++generation;
      clearTimeout(timer);
      let delay = 300000;
      try {
        const result = await apiJson<Engagement & { refreshIn?: number }>(
          apiPost("/api/ebay/engagement"),
          "Counts unavailable",
        );
        if (request !== generation) return;
        setData(result);
        delay = result.refreshIn ?? delay;
      } catch {
        // Keep the last counts during temporary network failures.
      }
      if (request === generation)
        timer = setTimeout(refresh, Math.max(1000, delay));
    }
    // Coalesce updates when a batch of listings finishes posting.
    timer = setTimeout(refresh, 500);
    window.addEventListener("focus", refresh);
    return () => {
      generation++;
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [key]);
  return key ? data : undefined;
}

export function ReconnectForViews() {
  return (
    <Link href="/settings#ebay-connection">Reconnect eBay to see views</Link>
  );
}

export function ListingCounts({
  item,
  data,
}: {
  item: ItemView;
  data?: Engagement;
}) {
  if (item.stage !== "posted" || !item.listingId) return null;
  const counts = data?.listings[item.listingId];
  if (!counts) return null;
  const { watchers, views } = counts;
  const labels = [];
  if (watchers != null)
    labels.push(`${watchers} watcher${watchers === 1 ? "" : "s"}`);
  if (views != null)
    labels.push(`${views} view${views === 1 ? "" : "s"} (30 days)`);
  return labels.length ? (
    <small className="row-meta">{labels.join(" · ")}</small>
  ) : null;
}
