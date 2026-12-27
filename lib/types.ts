import type { AspectMeta } from "./ebay/taxonomy";
import type { AiUsage } from "./ai-usage";
import type { ShippingSelection } from "./validation";
import type { ItemStage } from "./item-stage";
// Shape of a generated listing. Mirrors the JSON the model returns in the
// Python script's analyze_photos(), plus the routed profile.

export interface ListingResult {
  title: string;
  category?: string;
  category_hint?: string;
  category_id?: string;
  ebay_condition?: string;
  priceChangedAt?: string; // Server timestamp of the last confirmed live price edit.
  // Read-only snapshot. Never send these quantities or terms back during edits.
  importedOffer?: { marketplaceId: string; quantity?: number; bestOfferEnabled?: boolean };
  evidence?: Record<string, number[]>;
  // Stable provenance for each fact; indices alone depend on a mutable selection.
  evidencePhotoIds?: Record<string, string[]>;
  // Confidence (60–100) for specifics the AI estimated rather than read off a label.
  estimates?: Record<string, number>;
  brand?: string;
  item_type?: string;
  color?: string[] | string;
  size?: string;
  material?: string;
  condition?: string;
  condition_notes?: string;
  // Substantial defects the writer saw in the photos, for the seller to decide
  // on. Shown in the app and block posting until dismissed; never posted.
  review_flags?: string[];
  // Each factual claim the writer made and where it came from (photo, seller
  // notes, research or a best guess). Shown to the seller; never posted.
  claims?: import("./listing-claims").ListingClaim[];
  measurements?: string;
  description: string;
  suggested_price?: number | string;
  search_terms?: string[];
  seo_keywords?: string[];
  key_features?: string[];
  item_specifics?: Record<string, string>;
  item_profile?: string;
  // Weight/dimensions printed on the box or a label, converted to oz and
  // inches. The writer pre-fills empty shipping package fields from it.
  package?: PackageLabel;
}

export interface PackageLabel {
  weightOz?: number;
  lengthIn?: number;
  widthIn?: number;
  heightIn?: number;
  quote: string;
  photoIndices: number[];
}

export interface AnalyzeRequestBody {
  // Browser-resized JPEG data URLs or raw base64 strings.
  images: { mediaType: string; data: string }[];
  profile: string;
  // Optional model overrides; server falls back to its defaults when omitted.
  analysisModel?: string;
  routerModel?: string;
  // From the listing page: the seller's extra instructions, and the locked
  // values (lib/listing-locks.ts describeLocks) as prompt lines.
  sellerInstructions?: string;
  lockedFacts?: string;
}

export interface AnalyzeResponse {
  ok: boolean;
  listing?: ListingResult;
  error?: string;
}

export interface SortResponse {
  ok: boolean;
  groups?: { name: string; photoIndices: number[] }[];
  orphanIndices?: number[];
  error?: string;
}

// ── Client-side working model for the bulk flow ──────────────────────────────

export type ItemStatus = "idle" | "writing" | "done" | "error";

export type PostStatus = "idle" | "posting" | "posted" | "error";

// Manual cross-listing progress per platform; absent means not done yet.
export type CrossListPlatform = "poshmark" | "depop";
export interface CrossListStatus {
  status: "listed" | "skipped";
  url?: string;
}

// Market price check from active eBay comps (see lib/ebay/comps.ts). Advisory:
// shown beside the AI's estimate so the seller prices with real data in view.
export interface CompsSummary {
  ok: boolean;
  sources?: {
    id: string;
    title: string;
    url: string;
    price: number;
    shipping?: number;
    total?: number;
    condition: string;
  }[];
  checkedAt?: string;
  matchBasis?: string;
  query: string;
  count: number;
  median?: number;
  trimmedMean?: number;
  low?: number;
  high?: number;
  confidence: number;
  basis: string;
  // Median with the deployment's PRICE_MARKUP_PERCENT applied — what the
  // "use median" button should set. Absent when no markup is configured.
  listPrice?: number;
}

// A sold-price check through SoldComps (lib/services/sold-comps.ts). Only run
// when the owner asks, since each one uses a search from a monthly quota, and
// kept until a new check or a new listing from the photos replaces it.
export interface SoldCompSource {
  id: string;
  title: string;
  url: string;
  price: number; // for a best offer, the asking price: the accepted amount is never shown
  shipping?: number;
  total?: number;
  condition: string;
  soldDate?: string; // YYYY-MM-DD
  bestOffer: boolean; // left out of the stats
  auction: boolean;
  epid?: string;
  imageUrl?: string; // ~1600 px listing photo
}

export interface SoldCompsSummary {
  searchKey?: string; // Identify saved checks after listing edits.
  ok: boolean; // at least one sale counted in the stats
  query: string;
  checkedAt: string;
  days: number; // sales in this many days before checkedAt
  count: number;
  median?: number;
  trimmedMean?: number;
  low?: number;
  high?: number;
  confidence: number;
  basis: string;
  listPrice?: number; // median + PRICE_MARKUP_PERCENT, as for active comps
  sources: SoldCompSource[];
  // The account's monthly searches after this check, when SoldComps said.
  usage?: SoldCompsUsage;
}

export interface SoldCompsUsage {
  used: number;
  limit: number;
  resetAt?: string;
}

export interface ReviewProblem {
  field: string;
  problem: string;
  fix: string;
  level: "must fix" | "worth checking";
}

export interface ListingReview {
  status: "waiting" | "pending" | "done" | "failed" | "timeout";
  stale?: boolean;
  problems?: ReviewProblem[];
  jobId?: string;
  started?: boolean;
}

export interface ItemGroup {
  id: string;
  sku: string; // automatic, e.g. "Personal-0001"
  name: string;
  photoIds: string[];
  listing?: ListingResult;
  status: ItemStatus;
  error?: string;
  preparation?: PreparedCategory;
  preparationError?: string;
  usage?: AiUsage[];
  listingReview?: ListingReview;
  compsStatus?: "loading" | "unavailable" | "ready" | "stale";
  shipping?: Partial<ShippingSelection>;
  imageUrls?: string[];
  uploadedPhotoIds?: string[];
  // Opaque per-run marker the post job uses to tell its own earlier attempts
  // apart from an unrelated eBay listing that happens to share this item's
  // SKU (see lib/server/items.ts's claimPublicationAttempt/resolveAlreadyListed).
  // Not the SKU itself — never compare it to `sku` directly.
  publicationAttemptSku?: string;
  // Market price check (fetched right after the listing is written)
  comps?: CompsSummary;
  soldComps?: SoldCompsSummary;
  // eBay posting state (Phase 2)
  postStatus?: PostStatus;
  listingId?: string;
  postError?: string;
  // Non-fatal quality warnings from the last publish (e.g. schema unavailable)
  postWarnings?: string[];
  crossList?: Partial<Record<CrossListPlatform, CrossListStatus>>;
  // Sent to the listing writer with its normal prompt.
  aiInstructions?: string;
  // Lock keys (lib/listing-locks.ts): a (re)write keeps these values.
  lockedFields?: string[];
}

export interface PreparedCategory {
  suggestions?: import("./ebay/taxonomy").CategorySuggestion[];
  categoryId: string;
  categoryName: string;
  aspects: AspectMeta[];
  conditions: { value: string; label: string }[];
  expiresAt: number;
  signature: string;
  issues: string[];
}

// ── Server state (what GET /api/state returns) ──────────────────────────────

export interface PhotoView {
  id: string;
  uploadId: string;
  itemId: string | null;
  position: number;
  mediaType: string;
  analysisSelected: boolean;
  previewUrl: string;       // "/api/photos/<id>/preview"
  processed: boolean;
  error?: string;
}
export interface ItemView extends ItemGroup {
  postedAt?: string;
  liveVersion?: string; // Posted content and eBay identity, independent of local notes and cross-listing.
  stage: ItemStage;
  uploadId: string | null;
  locationNote: string;
  revision: number;
  updatedAt: string;         // ISO
}
export interface UploadView {
  id: string;
  state: "uploading" | "sorting" | "sorted" | "failed";
  photoCount: number;
  itemId?: string;           // photos are added to this item, not sorted
  error?: string;
  createdAt: string;
  updatedAt: string;
}
export interface ServerState {
  now: string;               // server time; pass back as `since`
  items: ItemView[];         // changed since `since` (all when no since)
  photos: PhotoView[];
  uploads: UploadView[];
  deletedItemIds: string[];  // deleted since `since`
  removedPhotoIds: string[]; // photos removed since `since` (clients drop them)
  reviewsEnabled: boolean;
  pausedReason: string | null;
  activeJobs: number;        // queued + running
}

// ── AI usage (what GET /api/usage returns) ──────────────────────────────────

export interface UsageSummary {
  days: number;
  since: string;          // ISO start of the oldest UTC day in the window
  calls: number;
  failedCalls: number;
  inputTokens: number;    // uncached input
  outputTokens: number;
  totalTokens: number;    // input + output + cache read + cache write
  estimatedUsd: number;   // calls on models with a known rate only
  unpricedCalls: number;  // calls that used tokens on a model with no rate
  daily: { date: string; usd: number; tokens: number }[]; // "YYYY-MM-DD", oldest first, one per day
}
