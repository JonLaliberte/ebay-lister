import { boolean, datetime, double, index, int, longtext, mysqlTable, text, varchar } from "drizzle-orm/mysql-core";

// All server state (Shared contracts in the plan). JSON lives in longtext
// columns and is (de)serialized with lib/server/json.ts: MariaDB reports its
// JSON type as text, so driver-side parsing is not reliable. Times are
// datetime(3) and always UTC.

export const uploads = mysqlTable("uploads", {
  id: varchar("id", { length: 36 }).primaryKey(),
  state: varchar("state", { length: 16 }).notNull(), // "uploading" | "sorting" | "sorted" | "failed"
  photoCount: int("photo_count").notNull().default(0),
  itemId: varchar("item_id", { length: 36 }),           // photos go to this item; null = sorted into new items
  error: text("error"),
  createdAt: datetime("created_at", { fsp: 3 }).notNull(),
  completedAt: datetime("completed_at", { fsp: 3 }),
  updatedAt: datetime("updated_at", { fsp: 3 }).notNull(),
}, (t) => [index("uploads_updated_idx").on(t.updatedAt)]);

export const photos = mysqlTable("photos", {
  id: varchar("id", { length: 36 }).primaryKey(),
  uploadId: varchar("upload_id", { length: 36 }).notNull(),
  itemId: varchar("item_id", { length: 36 }),          // null = inbox
  position: int("position").notNull().default(0),       // order within the item; 0 = cover
  mediaType: varchar("media_type", { length: 64 }).notNull(), // of the original
  analysisSelected: boolean("analysis_selected").notNull().default(true),
  processedAt: datetime("processed_at", { fsp: 3 }),
  error: text("error"),                                  // processing failure
  removedAt: datetime("removed_at", { fsp: 3 }),
  createdAt: datetime("created_at", { fsp: 3 }).notNull(),
  updatedAt: datetime("updated_at", { fsp: 3 }).notNull(),
}, (t) => [index("photos_item_idx").on(t.itemId), index("photos_upload_idx").on(t.uploadId), index("photos_updated_idx").on(t.updatedAt)]);

export const items = mysqlTable("items", {
  id: varchar("id", { length: 36 }).primaryKey(),
  uploadId: varchar("upload_id", { length: 36 }),
  sku: varchar("sku", { length: 50 }).notNull().unique(),
  name: varchar("name", { length: 255 }).notNull(),
  locationNote: varchar("location_note", { length: 255 }).notNull().default(""),
  aiInstructions: text("ai_instructions"),               // sent with the writer prompt
  locks: longtext("locks"),                              // LockedValues JSON (lib/listing-locks.ts)
  stage: varchar("stage", { length: 16 }).notNull(),    // ItemStage
  revision: int("revision").notNull().default(0),
  lastSaveId: varchar("last_save_id", { length: 64 }),
  listing: longtext("listing"),                          // ListingResult JSON
  preparation: longtext("preparation"),                  // PreparedCategory JSON
  preparationError: text("preparation_error"),
  listingReview: longtext("listing_review"),             // ListingReview JSON
  comps: longtext("comps"),                              // CompsSummary JSON
  compsStatus: varchar("comps_status", { length: 16 }),  // "loading" | "ready" | "unavailable" | "stale"
  soldComps: longtext("sold_comps"),                     // SoldCompsSummary JSON; kept across edits
  shipping: longtext("shipping"),                        // Partial<ShippingSelection> JSON
  crossList: longtext("cross_list"),                     // ItemGroup["crossList"] JSON
  usage: longtext("usage"),                              // AiUsage[] JSON
  ebayListingId: varchar("ebay_listing_id", { length: 32 }),
  ebayOfferId: varchar("ebay_offer_id", { length: 32 }),
  imageUrls: longtext("image_urls"),                     // string[] JSON
  uploadedPhotoIds: longtext("uploaded_photo_ids"),      // string[] JSON
  inventoryClaimedSku: varchar("inventory_claimed_sku", { length: 50 }), // eBay confirmed absent before this item's first inventory PUT
  publicationAttemptSku: varchar("publication_attempt_sku", { length: 50 }), // opaque "<sku>#<claimedUntilMs>" token or contested "<sku>#*", not the SKU itself — see items.ts claimPublicationAttempt
  postWarnings: longtext("post_warnings"),               // string[] JSON
  error: text("error"),
  postedAt: datetime("posted_at", { fsp: 3 }),
  createdAt: datetime("created_at", { fsp: 3 }).notNull(),
  updatedAt: datetime("updated_at", { fsp: 3 }).notNull(),
}, (t) => [index("items_updated_idx").on(t.updatedAt), index("items_stage_idx").on(t.stage)]);

export const jobs = mysqlTable("jobs", {
  id: varchar("id", { length: 36 }).primaryKey(),
  kind: varchar("kind", { length: 16 }).notNull(),       // JobKind
  subjectId: varchar("subject_id", { length: 36 }).notNull(),
  subjectRevision: int("subject_revision").notNull().default(0),
  state: varchar("state", { length: 16 }).notNull(),     // "queued" | "running" | "done" | "failed"
  attempts: int("attempts").notNull().default(0),
  transientRetries: int("transient_retries").notNull().default(0),
  runAfter: datetime("run_after", { fsp: 3 }).notNull(),
  claimedUntil: datetime("claimed_until", { fsp: 3 }),
  lastError: text("last_error"),
  createdAt: datetime("created_at", { fsp: 3 }).notNull(),
  updatedAt: datetime("updated_at", { fsp: 3 }).notNull(),
}, (t) => [index("jobs_ready_idx").on(t.state, t.kind, t.runAfter), index("jobs_subject_idx").on(t.subjectId)]);

export const settings = mysqlTable("settings", {
  key: varchar("key", { length: 64 }).primaryKey(),
  value: longtext("value").notNull(),                    // JSON
  updatedAt: datetime("updated_at", { fsp: 3 }).notNull(),
});

// Items deleted by the owner, so polling clients can drop them.
export const deletedItems = mysqlTable("deleted_items", {
  id: varchar("id", { length: 36 }).primaryKey(),
  deletedAt: datetime("deleted_at", { fsp: 3 }).notNull(),
}, (t) => [index("deleted_items_at_idx").on(t.deletedAt)]);

export const ebayConnection = mysqlTable("ebay_connection", {
  id: int("id").primaryKey(),                            // always 1
  sealed: text("sealed").notNull(),
  updatedAt: datetime("updated_at", { fsp: 3 }).notNull(),
});

// One row per OpenAI call (lib/ai-usage.ts reports every call). Kept apart
// from items so sorting calls, rewrites and deleted items still count.
// estimated_usd is NULL when the model has no known rate.
export const aiUsage = mysqlTable("ai_usage", {
  id: varchar("id", { length: 36 }).primaryKey(),
  stage: varchar("stage", { length: 32 }).notNull(),
  model: varchar("model", { length: 64 }).notNull(),
  inputTokens: int("input_tokens").notNull().default(0),
  outputTokens: int("output_tokens").notNull().default(0),
  cacheReadTokens: int("cache_read_tokens").notNull().default(0),
  cacheWriteTokens: int("cache_write_tokens").notNull().default(0),
  estimatedUsd: double("estimated_usd"),
  ok: boolean("ok").notNull(),
  ms: int("ms").notNull().default(0),
  createdAt: datetime("created_at", { fsp: 3 }).notNull(),
}, (t) => [index("ai_usage_created_idx").on(t.createdAt)]);

// Stage the local copy outside items until eBay confirms conversion. No
// incomplete item can enter the normal editing, posting or deletion paths.
export const ebayImports = mysqlTable("ebay_imports", {
  listingId: varchar("listing_id", { length: 32 }).primaryKey(),
  sku: varchar("sku", { length: 50 }).notNull().unique(),
  originalSku: varchar("original_sku", { length: 50 }).notNull(),
  itemId: varchar("item_id", { length: 36 }).notNull(),
  snapshot: longtext("snapshot").notNull(),
  copied: int("copied").notNull().default(0),
  step: varchar("step", { length: 16 }).notNull(),
  offerId: varchar("offer_id", { length: 32 }),
});
