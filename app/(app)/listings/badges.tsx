"use client";

import type { Engagement } from "@/lib/ebay/engagement";
import { listingAdvice } from "@/lib/price-drop";
import { STATUS_META, listingStatus, marketplaceChips } from "@/lib/listing-status";
import type { ItemView } from "@/lib/types";
import { useLister } from "../lister-context";

export function StatusPill({ item, engagement }: { item: ItemView; engagement?: Engagement }) {
  const drop = listingAdvice(item, engagement);
  const status = listingStatus(item);
  const meta = STATUS_META[status];
  return (
    <>
      <span className={`pill pill-${meta.tone}`}>
        {(status === "writing" || status === "posting") && (
          <span className="spinner small" aria-hidden="true" />
        )}
        {meta.label}
      </span>
      {drop && <span className="pill pill-warn" title={drop.reason}>
        {drop.price === null ? "Check visibility" : `Lower to $${drop.price.toFixed(2)}?`}
      </span>}
    </>
  );
}

export function MarketplaceChips({ item }: { item: ItemView }) {
  return (
    <ul className="mk-chips" aria-label="Marketplaces">
      {marketplaceChips(item).map((c) => (
        <li key={c.id}>
          {c.href ? (
            <a className={`mk-chip mk-${c.state}`} href={c.href} target="_blank" rel="noopener noreferrer">
              {c.label} · {c.text}
            </a>
          ) : (
            <span className={`mk-chip mk-${c.state}`}>
              {c.label} · {c.text}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

export function Thumb({ item, size = "sm" }: { item: ItemView; size?: "sm" | "lg" }) {
  const { photoById } = useLister();
  const cover = item.photoIds[0] ? photoById(item.photoIds[0]) : undefined;
  return cover?.processed ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img className={`thumb thumb-${size}`} src={cover.previewUrl} alt="" loading="lazy" />
  ) : (
    <span className={`thumb thumb-${size} thumb-empty`} aria-hidden="true" />
  );
}
