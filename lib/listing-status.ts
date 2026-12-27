import { labelConditions } from "@/lib/condition-grade";
import { clientIssues, compareItems, needsEbayConnection } from "@/lib/item-filters";
import { conditionLabel } from "@/lib/format";
import { isBusy } from "@/lib/item-stage";
import type { CrossListPlatform, ItemView } from "@/lib/types";

// The one status the owner sees for a listing, derived from its server stage
// (spec 2026-09-27 §3). `issues` defaults to the review issues; tests pass it.
export type ListingStatus = "review" | "writing" | "attention" | "ready" | "posting" | "posted";
export type StatusTab = "all" | ListingStatus;
export type Tone = "info" | "muted" | "warn" | "ready" | "done";

export const STATUS_META: Record<ListingStatus, { label: string; tone: Tone }> = {
  review: { label: "To review", tone: "info" },
  writing: { label: "Writing", tone: "muted" },
  attention: { label: "Needs attention", tone: "warn" },
  ready: { label: "Ready", tone: "ready" },
  posting: { label: "Posting", tone: "muted" },
  posted: { label: "Posted", tone: "done" },
};

export const STATUS_TABS: { id: StatusTab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "review", label: "To review" },
  { id: "attention", label: "Needs attention" },
  { id: "ready", label: "Ready" },
  { id: "writing", label: "Writing" },
  { id: "posting", label: "Posting" },
  { id: "posted", label: "Posted" },
];

export function listingStatus(item: ItemView, issues?: string[]): ListingStatus {
  switch (item.stage) {
    case "grouped":
      return "review";
    case "writing":
      return "writing";
    case "write_error":
    case "post_error":
      return "attention";
    case "posting":
      return "posting";
    case "posted":
      return "posted";
    default:
      return (issues ?? clientIssues(item)).length ? "attention" : "ready";
  }
}

export function countByStatus(
  items: ItemView[],
  issuesOf: (i: ItemView) => string[] = clientIssues,
): Record<StatusTab, number> {
  const counts: Record<StatusTab, number> = {
    all: 0, review: 0, writing: 0, attention: 0, ready: 0, posting: 0, posted: 0,
  };
  for (const i of items) {
    counts.all++;
    counts[listingStatus(i, i.stage === "ready" ? issuesOf(i) : [])]++;
  }
  return counts;
}

// One line saying what the owner has to do next, or null when nothing.
export function statusDetail(item: ItemView, issues?: string[]): string | null {
  if (needsEbayConnection(item)) return "Connect eBay in Settings to post.";
  switch (item.stage) {
    case "grouped":
      return item.photoIds.length
        ? "Confirm the photos to write this listing."
        : "Add photos to this listing.";
    case "write_error":
      return item.error || "Writing failed.";
    case "posted":
      return item.postWarnings?.find((w) => w.startsWith("Import needs attention.")) ?? null;
    case "post_error":
      return item.postError || "Posting failed.";
    case "ready":
      return (issues ?? clientIssues(item))[0] ?? null;
    default:
      return null;
  }
}

export type ChipState = "live" | "posting" | "failed" | "ready" | "draft" | "listed" | "skipped" | "none";
export interface MarketplaceChip {
  id: "ebay" | CrossListPlatform;
  label: string;
  state: ChipState;
  text: string;
  href?: string;
}

const EBAY_TEXT: Record<"live" | "posting" | "failed" | "ready" | "draft", string> = {
  live: "Live", posting: "Posting", failed: "Failed", ready: "Ready", draft: "Draft",
};

export function marketplaceChips(item: ItemView, issues?: string[]): MarketplaceChip[] {
  const ebayState =
    item.stage === "posted" ? "live"
    : item.stage === "posting" ? "posting"
    : item.stage === "post_error" ? "failed"
    : listingStatus(item, issues) === "ready" ? "ready"
    : "draft";
  const ebay: MarketplaceChip = {
    id: "ebay",
    label: "eBay",
    state: ebayState,
    text: EBAY_TEXT[ebayState],
    href: ebayState === "live" && item.listingId ? `https://www.ebay.com/itm/${item.listingId}` : undefined,
  };
  const cross = (id: CrossListPlatform, label: string): MarketplaceChip => {
    const s = item.crossList?.[id];
    if (!s) return { id, label, state: "none", text: "Not listed" };
    return s.status === "listed"
      ? { id, label, state: "listed", text: "Listed", href: s.url || undefined }
      : { id, label, state: "skipped", text: "Skipped" };
  };
  return [ebay, cross("poshmark", "Poshmark"), cross("depop", "Depop")];
}

export function listingPrice(item: ItemView): number | null {
  const v = item.listing?.suggested_price;
  const n = typeof v === "string" ? parseFloat(v) : v;
  return n === undefined || Number.isNaN(n) || n <= 0 ? null : n;
}

// The condition eBay gets: the category's condition the owner (or bulk edit)
// chose, else the model's condition tier until one is chosen.
export function conditionText(item: ItemView): string {
  const chosen = item.listing?.ebay_condition;
  const label = chosen && labelConditions(item.preparation?.conditions ?? []).find((c) => c.value === chosen)?.label;
  return label || conditionLabel(item.listing?.condition);
}

// The server refuses to delete posted listings (they are the listing record)
// and busy ones (a job owns them).
export function canDelete(item: Pick<ItemView, "stage">): boolean {
  return item.stage !== "posted" && !isBusy(item.stage);
}

export function matchesSearch(item: ItemView, q: string): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = [item.sku, item.name, item.listing?.title, item.listing?.brand, item.locationNote]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return words.every((w) => hay.includes(w));
}

export type SortKey = "updated" | "sku" | "price" | "title";
export const SORT_OPTIONS: { id: SortKey; label: string }[] = [
  { id: "updated", label: "Recently updated" },
  { id: "sku", label: "SKU" },
  { id: "price", label: "Price (high to low)" },
  { id: "title", label: "Title (A–Z)" },
];

const titleOf = (i: ItemView) => i.listing?.title || i.name;

export function sortListings(items: ItemView[], key: SortKey): ItemView[] {
  const by: Record<SortKey, (a: ItemView, b: ItemView) => number> = {
    updated: (a, b) => b.updatedAt.localeCompare(a.updatedAt),
    sku: () => 0,
    price: (a, b) => (listingPrice(b) ?? -1) - (listingPrice(a) ?? -1),
    title: (a, b) => titleOf(a).localeCompare(titleOf(b), "en", { sensitivity: "base" }),
  };
  return [...items].sort((a, b) => by[key](a, b) || compareItems(a, b));
}

// Index filters live in the query string so reloads and sidebar links keep them.
export type IndexView = "table" | "grid";
export interface IndexQuery {
  status: StatusTab;
  q: string;
  sort: SortKey;
  view: IndexView;
}
export const DEFAULT_INDEX_QUERY: IndexQuery = { status: "all", q: "", sort: "updated", view: "table" };

export function parseIndexQuery(params: { get(name: string): string | null }): IndexQuery {
  const status = params.get("status");
  const sort = params.get("sort");
  const view = params.get("view");
  return {
    status: STATUS_TABS.some((t) => t.id === status) ? (status as StatusTab) : DEFAULT_INDEX_QUERY.status,
    q: params.get("q") ?? "",
    sort: SORT_OPTIONS.some((o) => o.id === sort) ? (sort as SortKey) : DEFAULT_INDEX_QUERY.sort,
    view: view === "grid" || view === "table" ? view : DEFAULT_INDEX_QUERY.view,
  };
}

export function indexQueryString(q: IndexQuery): string {
  const out = new URLSearchParams();
  for (const key of ["status", "q", "sort", "view"] as const)
    if (q[key] !== DEFAULT_INDEX_QUERY[key]) out.set(key, q[key]);
  return out.toString();
}
