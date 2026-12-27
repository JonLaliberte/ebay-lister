import { buildCompQuery } from "./ebay/comp-query";
import type { Counts, Engagement } from "./ebay/engagement";
import { isPersonalSku } from "./sku";
import type { ItemView, ListingResult } from "./types";

export function compSearchKey(listing: ListingResult) {
  return JSON.stringify([
    listing.title,
    buildCompQuery(listing),
    listing.category_id,
    listing.ebay_condition,
    listing.condition,
    listing.brand,
    listing.item_type,
    listing.size,
    listing.material,
    listing.item_specifics,
  ]);
}

const DAY = 86_400_000;

export function listingAdvice(item: ItemView, engagement?: Engagement) {
  return priceDrop(
    item,
    Date.now(),
    item.listingId ? engagement?.listings[item.listingId] : undefined,
  );
}

function trafficAdvice(
  days: number,
  cents: number,
  { views, watchers }: Counts,
) {
  if (views == null && watchers == null) return null;
  const traffic =
    views == null
      ? "Views unavailable"
      : `${views} view${views === 1 ? "" : "s"} in 30 days`;
  const interest =
    watchers == null
      ? "Watchers unavailable"
      : `${watchers} watcher${watchers === 1 ? "" : "s"}`;
  const summary = `Live ${days} days · ${traffic} · ${interest}. Too few saved comps.`;
  // Fewer than one view per day points to a visibility issue first.
  if (views != null && views < 30)
    return {
      traffic: true,
      price: null,
      reason: `${summary} Low visibility. Check the title and first photo before lowering the price.`,
    };
  if (views == null && !watchers)
    return {
      traffic: true,
      price: null,
      reason: `${summary} Check visibility before lowering the price.`,
    };

  const discount = Math.floor(cents / (watchers === 0 ? 10 : 20));
  if (!discount) return null;
  const why =
    watchers === 0
      ? "People look but nobody is watching. Try 10% off."
      : watchers
        ? "A smaller cut may interest watchers. Try 5% off."
        : "People are looking. Try 5% off.";
  return {
    traffic: true,
    price: (cents - discount) / 100,
    reason: `${summary} ${why}`,
  };
}

export function priceDrop(item: ItemView, now = Date.now(), counts?: Counts) {
  const { listing, postedAt, soldComps, comps } = item;
  if (
    item.stage !== "posted" ||
    !isPersonalSku(item.sku) ||
    !item.listingId ||
    !listing ||
    !postedAt
  )
    return null;
  const days = Math.floor((now - Date.parse(postedAt)) / DAY);
  if (
    !(days >= 30) ||
    !(now - Date.parse(listing.priceChangedAt ?? postedAt) >= 14 * DAY)
  )
    return null;

  // A paid check is kept across edits. Only prefer it for the same search.
  const sold =
    soldComps?.searchKey === compSearchKey(listing) ? soldComps : undefined;
  const active = item.compsStatus === "ready" ? comps : undefined;
  const market = sold && sold.count >= 3 ? sold : active;
  const cents = Math.round(Number(listing.suggested_price) * 100);
  if (!Number.isSafeInteger(cents) || cents <= 0) return null;
  if (!market || market.count < 3) {
    if (!counts || item.compsStatus === "loading") return null;
    return trafficAdvice(days, cents, counts);
  }
  if (!market.ok || !market.median) return null;
  const median = Math.round(market.median * 100);
  if (!(median > 0) || cents * 10 < median * 11) return null;
  // Round the discount down to keep even fractional cents within the cap.
  const target = Math.max(median, cents - Math.floor(cents / 10));
  if (target >= cents) return null;
  return {
    traffic: false,
    price: target / 100,
    reason: `Live ${days} days · Median of ${market.count} ${market === sold ? "sold" : "active"} comps $${market.median.toFixed(2)}`,
  };
}
