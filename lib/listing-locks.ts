import type { ListingResult } from "./types";

// Listing fields the owner can lock. A (re)write keeps a locked field's value
// and sends it to the AI as a seller-confirmed fact. Item specifics lock one
// by one, as `specific:<name>`.
export const LOCKABLE_FIELDS = {
  title: "Title",
  suggested_price: "Price",
  condition: "Condition",
  brand: "Brand",
  size: "Size",
  description: "Description",
  condition_notes: "Condition notes",
  category: "Category",
} as const;

export type LockableField = keyof typeof LOCKABLE_FIELDS;

const SPECIFIC = "specific:";
export const specificLock = (name: string) => SPECIFIC + name;
export const LOCK_KEY_PATTERN = new RegExp(
  `^(${Object.keys(LOCKABLE_FIELDS).join("|")}|${SPECIFIC}.{1,100})$`,
  "s",
);

// Lock key → the value it keeps. Stored on the item (items.locks) apart from
// the listing, so locks survive a photo change that clears the listing.
export type LockedValues = Record<string, unknown>;

type ConditionLock = Pick<ListingResult, "condition" | "ebay_condition">;
type CategoryLock = Pick<ListingResult, "category" | "category_hint" | "category_id">;

export function lockLabel(key: string): string {
  return key.startsWith(SPECIFIC)
    ? key.slice(SPECIFIC.length)
    : (LOCKABLE_FIELDS[key as LockableField] ?? key);
}

function readLock(listing: ListingResult, key: string): unknown {
  if (key.startsWith(SPECIFIC))
    return listing.item_specifics?.[key.slice(SPECIFIC.length)] ?? "";
  switch (key as LockableField) {
    case "condition":
      return { condition: listing.condition, ebay_condition: listing.ebay_condition } satisfies ConditionLock;
    case "category":
      return {
        category: listing.category,
        category_hint: listing.category_hint,
        category_id: listing.category_id,
      } satisfies CategoryLock;
    case "brand":
      return listing.brand ?? listing.item_specifics?.Brand ?? "";
    case "size":
      return listing.size ?? listing.item_specifics?.Size ?? "";
    case "suggested_price":
      return listing.suggested_price ?? "";
    default:
      return listing[key as "title" | "description" | "condition_notes"] ?? "";
  }
}

/**
 * The values `keys` lock: read from `listing` when there is one, otherwise
 * kept from `previous` (a regrouped item has no listing, but its locks stand).
 */
export function snapshotLocks(
  keys: readonly string[],
  listing: ListingResult | null | undefined,
  previous: LockedValues,
): LockedValues {
  const out: LockedValues = {};
  for (const key of new Set(keys)) {
    const value = listing ? readLock(listing, key) : previous[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function setSpecific(listing: ListingResult, name: string, value: string): void {
  const specifics = { ...listing.item_specifics };
  if (value.trim()) specifics[name] = value;
  else delete specifics[name];
  listing.item_specifics = specifics;
  // A seller-confirmed value, not something the AI read or guessed.
  if (listing.evidence?.[name]) {
    listing.evidence = { ...listing.evidence };
    delete listing.evidence[name];
  }
  if (listing.evidencePhotoIds?.[name]) {
    listing.evidencePhotoIds = { ...listing.evidencePhotoIds };
    delete listing.evidencePhotoIds[name];
  }
  if (listing.estimates?.[name] !== undefined) {
    listing.estimates = { ...listing.estimates };
    delete listing.estimates[name];
  }
}

/** A copy of `listing` with every locked value put back. */
export function applyLocks(listing: ListingResult, locks: LockedValues): ListingResult {
  const out: ListingResult = { ...listing };
  for (const [key, value] of Object.entries(locks)) {
    if (key.startsWith(SPECIFIC)) {
      setSpecific(out, key.slice(SPECIFIC.length), String(value ?? ""));
      continue;
    }
    switch (key as LockableField) {
      case "condition":
        Object.assign(out, value as ConditionLock);
        break;
      case "category":
        Object.assign(out, value as CategoryLock);
        break;
      case "brand":
        out.brand = String(value ?? "");
        setSpecific(out, "Brand", out.brand);
        break;
      case "size":
        out.size = String(value ?? "");
        setSpecific(out, "Size", out.size);
        break;
      case "suggested_price":
        out.suggested_price = value as ListingResult["suggested_price"];
        break;
      case "title":
      case "description":
      case "condition_notes":
        out[key as "title" | "description" | "condition_notes"] = String(value ?? "");
        break;
    }
  }
  return out;
}

function describeValue(key: string, value: unknown): string {
  if (key === "condition") {
    const c = value as ConditionLock;
    return [c.condition, c.ebay_condition].filter(Boolean).join(" / eBay ");
  }
  if (key === "category") {
    const c = value as CategoryLock;
    return [c.category, c.category_hint, c.category_id && `eBay category ${c.category_id}`]
      .filter(Boolean)
      .join(" / ");
  }
  return String(value ?? "");
}

/** Locked values as prompt lines, e.g. "- Brand: Nike". Empty ones are skipped. */
export function describeLocks(locks: LockedValues): string {
  return Object.entries(locks)
    .map(([key, value]) => [lockLabel(key), describeValue(key, value).trim()] as const)
    .filter(([, text]) => text)
    .map(([label, text]) => `- ${label}: ${text}`)
    .join("\n");
}
