import {
  importedFields,
  tradingFields,
  type TradingFields,
} from "./import-fields";
import mysql from "mysql2/promise";
import sharp from "sharp";
import { randomUUID } from "node:crypto";
import { eq, isNotNull } from "drizzle-orm";
import {
  ImportError,
  ConversionRefused,
  inspect,
  personal,
  type ImportProvider,
} from "@/lib/ebay/import";
import type { ListingResult } from "@/lib/types";
import { getDb } from "./db";
import { ebayImports, items, photos, uploads } from "./schema";
import { allocateSku, nextSkuNumber } from "./settings";
import { makeVariants } from "./photo-processing";
import { putOriginal, putVariant } from "./photo-store";

type Job = typeof ebayImports.$inferSelect;
type Snapshot = {
  trading: TradingFields;
  listing: ListingResult;
  urls: string[];
  photoIds: string[];
  mediaTypes: string[];
  refusal?: string;
};
export type PreviewRow = {
  id: string;
  title: string;
  reason: string;
  originalSku?: string;
  price?: string;
  currency?: string;
  sku?: string;
  resume?: boolean;
  jobId?: string;
  notice?: string;
};
export type Preview = { rows: PreviewRow[]; next: number; trial: boolean };
const changed =
  "Listing changed or is no longer active and Personal. Refresh the preview.";

// A numbered SKU never qualifies on its own. Only a saved intent to revise
// this exact item can authorize recovery after the original SKU has gone.
function renamed(job: Job | undefined, id: string, sku: string) {
  return (
    !!job &&
    job.listingId === id &&
    personal(job.originalSku) &&
    ["revising", "renamed", "migrating", "converted"].includes(job.step) &&
    job.sku === sku
  );
}
async function current(api: ImportProvider, id: string, job?: Job) {
  const item = await api.get(id);
  if (
    item.ItemID !== id ||
    item.SellingStatus.ListingStatus !== "Active" ||
    (!personal(item.SKU) && !renamed(job, id, item.SKU))
  )
    throw new ImportError(changed);
  return item;
}
async function known(id: string) {
  const [existing] = await getDb()
    .select({ id: items.id })
    .from(items)
    .where(eq(items.ebayListingId, id));
  return existing;
}
export async function preview(api: ImportProvider): Promise<Preview> {
  const db = getDb();
  const jobs = new Map(
    (await db.select().from(ebayImports)).map((j) => [j.listingId, j]),
  );
  const trial = ![...jobs.values()].some((j) => j.step === "done");
  const pending = trial && jobs.size > 0;
  const existing = new Set(
    (
      await db
        .select({ id: items.ebayListingId })
        .from(items)
        .where(isNotNull(items.ebayListingId))
    ).map((r) => r.id),
  );
  const active = await api.active(
    (id, sku) => personal(sku) || renamed(jobs.get(id), id, sku),
  );
  const rows: PreviewRow[] = [];
  const seen = new Set<string>();
  for (const { id, sku, title, price, currency } of active) {
    const job = jobs.get(id);
    if (seen.has(id) || (!personal(sku) && !renamed(job, id, sku))) continue;
    const pendingJob = job && job.step !== "done" ? job : undefined;
    const jobInfo = pendingJob
      ? {
          jobId: pendingJob.itemId,
          sku: pendingJob.sku,
          notice: [
            renamed(job, id, sku) ? "eBay SKU " + sku : "",
            JSON.parse(pendingJob.snapshot).refusal,
          ]
            .filter(Boolean)
            .join(". "),
        }
      : {};
    try {
      const item = await current(api, id, job);
      seen.add(id);
      const reason =
        existing.has(id) || job?.step === "done"
          ? "Already in the app"
          : job?.step === "converted" ||
              (job?.step === "migrating" &&
                renamed(job, id, item.SKU) &&
                (await api.offer(job.sku, id)))
            ? ""
            : inspect(item).reason ||
              (pending && !job
                ? "Finish or discard the trial import first."
                : "");
      rows.push({
        id,
        title: item.Title,
        originalSku: job?.originalSku ?? item.SKU,
        price: item.SellingStatus.CurrentPrice ?? price,
        currency: item.Currency ?? currency,
        reason,
        ...jobInfo,
        resume: !!job && !reason,
      });
    } catch (e) {
      if (e instanceof ImportError && e.message === changed) continue;
      seen.add(id);
      rows.push({
        id,
        title: title || "Listing " + id,
        originalSku: job?.originalSku ?? sku,
        price,
        currency,
        ...jobInfo,
        reason:
          e instanceof ImportError
            ? e.message
            : "Could not verify details. Refresh to retry.",
      });
    }
  }
  // Only local checkpoint metadata for jobs no longer found in the Personal list.
  for (const job of jobs.values()) {
    if (job.step !== "done" && !seen.has(job.listingId))
      rows.push({
        id: job.listingId,
        title: "Unfinished import",
        originalSku: job.originalSku,
        jobId: job.itemId,
        sku: job.sku,
        reason: "No longer found among eligible active listings.",
        notice: JSON.parse(job.snapshot).refusal,
      });
  }
  return { rows, trial, next: await nextSkuNumber() };
}
async function reserve(api: ImportProvider, id: string) {
  if (await known(id)) throw new ImportError("Already in the app.");
  const [job] = await getDb()
    .select()
    .from(ebayImports)
    .where(eq(ebayImports.listingId, id));
  // A confirmed migration already has a validated snapshot and local photos.
  if (job?.step === "converted" && job.offerId) return;
  // Never accept a browser-provided item number as proof of ownership.
  const active = await api.active(
    (key, sku) => key === id && (personal(sku) || renamed(job, id, sku)),
  );
  if (
    !active.some(
      (a) => a.id === id && (personal(a.sku) || renamed(job, id, a.sku)),
    )
  )
    throw new ImportError(changed);
  const item = await current(api, id, job);
  if (!job) {
    const jobs = await getDb()
      .select({ step: ebayImports.step })
      .from(ebayImports);
    if (jobs.length && !jobs.some((j) => j.step === "done"))
      throw new ImportError("Finish or discard the trial import first.");
  }
  const { reason, listing, urls } = inspect(item);
  const converted =
    job && job.step === "migrating" && (await api.offer(job.sku, id));
  if (!listing || !urls.length || (reason && !converted))
    throw new ImportError(reason);
  if (job) {
    const old: Snapshot = JSON.parse(job.snapshot);
    const unchanged =
      JSON.stringify(urls) === JSON.stringify(old.urls) && old.mediaTypes;
    const fresh: Snapshot = {
      ...old,
      trading: converted && old.trading ? old.trading : tradingFields(item),
      listing,
      urls,
      photoIds: urls.map((_, i) => old.photoIds[i] ?? randomUUID()),
      mediaTypes: unchanged ? old.mediaTypes : [],
    };
    await getDb()
      .update(ebayImports)
      .set({
        snapshot: JSON.stringify(fresh),
        copied: unchanged ? job.copied : 0,
      })
      .where(eq(ebayImports.listingId, id));
    return;
  }
  const snapshot: Snapshot = {
    trading: tradingFields(item),
    listing,
    urls,
    photoIds: urls.map(() => randomUUID()),
    mediaTypes: [],
  };
  await allocateSku({
    listingId: id,
    itemId: randomUUID(),
    step: "copying",
    originalSku: item.SKU,
    snapshot: JSON.stringify(snapshot),
  });
}

async function checkWrite(api: ImportProvider, job: Job, rename: boolean) {
  const { listingId: id, originalSku, sku } = job;
  if (!personal(originalSku) || (await known(id)))
    throw new ImportError(changed);
  let conflict = false;
  const active = await api.active((key, value) => {
    if (key !== id && value.trim().toLowerCase() === sku.toLowerCase())
      conflict = true;
    return key === id && (personal(value) || renamed(job, id, value));
  });
  if (conflict)
    throw new ImportError("The reserved SKU is already in use on eBay.");
  if (!active.length) throw new ImportError(changed);
  const item = await current(api, id, job);
  if (rename ? !personal(item.SKU) : !renamed(job, id, item.SKU))
    throw new ImportError(changed);
  const { reason } = inspect(item);
  if (reason) throw new ImportError(reason);
}

// Serialize import and discard across processes, including the gap before
// the first reservation. Closing this dedicated connection releases GET_LOCK.
async function exclusive<T>(work: () => Promise<T>) {
  const conn = await mysql.createConnection(process.env.DATABASE_URL!);
  try {
    const [rows] = await conn.query<mysql.RowDataPacket[]>(
      "SELECT GET_LOCK(CONCAT(DATABASE(), ':personal-import'), 0) AS acquired",
    );
    if (rows[0].acquired !== 1)
      throw new ImportError(
        "Already importing a listing. Wait for it to finish and refresh.",
      );
    return await work();
  } finally {
    await conn.end();
  }
}
export function discardImport(id: string, jobId: string) {
  return exclusive(async () => {
    const where = eq(ebayImports.listingId, id);
    const [job] = await getDb().select().from(ebayImports).where(where);
    if (!job || job.itemId !== jobId || job.step === "done")
      throw new ImportError("This import changed. Refresh the preview.");
    await getDb().delete(ebayImports).where(where);
  });
}
export function importOne(api: ImportProvider, id: string) {
  return exclusive(() => runImport(api, id));
}

// Commit one checkpoint at a time. A row lock serializes concurrent retries.
// Persist intent before each remote write and reconcile lost replies on retry.
async function runImport(api: ImportProvider, id: string) {
  await reserve(api, id);
  const where = eq(ebayImports.listingId, id);
  for (;;) {
    const result = await getDb().transaction(async (tx) => {
      const [job] = await tx
        .select()
        .from(ebayImports)
        .where(where)
        .for("update");
      const { sku, itemId, step, copied } = job;
      const save = (values: Partial<Job>) =>
        tx.update(ebayImports).set(values).where(where);
      if (step === "done") return { sku, itemId };
      if (!personal(job.originalSku)) throw new ImportError(changed);
      const snapshot: Snapshot = JSON.parse(job.snapshot);
      const { listing, urls, photoIds, mediaTypes } = snapshot;
      if (copied < urls.length) {
        const bytes = await api.photo(urls[copied]);
        const photoId = photoIds[copied];
        const { format } = await sharp(bytes).metadata();
        if (
          !format ||
          !["jpeg", "png", "webp", "gif", "avif", "heif", "tiff"].includes(
            format,
          )
        )
          throw new ImportError("Unsupported photo type.");
        mediaTypes[copied] = "image/" + format;
        const variants = await makeVariants(bytes);
        await putOriginal(photoId, bytes);
        for (const [key, data] of variants)
          await putVariant(photoId, key, data);
        await save({
          copied: copied + 1,
          snapshot: JSON.stringify(snapshot),
          step:
            step === "copying" && copied + 1 === urls.length
              ? "revising"
              : step,
        });
      } else if (step === "revising") {
        const item = await current(api, id, job);
        if (personal(item.SKU)) {
          if (await api.offer(sku, id))
            throw new ImportError("An offer already exists.");
          await checkWrite(api, job, true);
          await api.revise(id, sku);
        }
        await save({ step: "renamed" });
      } else if (step === "renamed") {
        await save({ step: "migrating" });
      } else if (step === "migrating") {
        let offerId = await api.offer(sku, id);
        if (!offerId) {
          await checkWrite(api, job, false);
          try {
            offerId = await api.migrate(id, sku);
          } catch (e) {
            if (!(e instanceof ConversionRefused)) throw e;
            snapshot.refusal = e.message;
            await save({ snapshot: JSON.stringify(snapshot) });
            return e;
          }
        }
        await save({ step: "converted", offerId });
      } else if (step === "converted" && job.offerId) {
        if (await known(id)) throw new ImportError("Already in the app.");
        const fields = await importedFields(
          api,
          id,
          sku,
          job.offerId,
          listing,
          snapshot.trading,
        ).catch((error: unknown) => {
          // Enrichment must never strand an already migrated listing.
          console.warn(
            "[import] Using saved snapshot",
            id,
            error instanceof Error ? error.name : "unknown",
          );
          return {
            listing,
            preparation: undefined,
            shipping: undefined,
            warnings: [
              "Could not load all converted details. Compare this listing with eBay before editing.",
            ],
          };
        });
        const warnings = fields.warnings.map(
          (message) => "Import needs attention. " + message,
        );
        const now = new Date();
        const start = Date.parse(snapshot.trading?.startTime ?? "");
        const dates = { createdAt: now, updatedAt: now };
        await tx.insert(uploads).values({
          id: itemId,
          itemId,
          state: "sorted",
          photoCount: urls.length,
          completedAt: now,
          ...dates,
        });
        await tx.insert(photos).values(
          photoIds.map((photoId, position) => ({
            id: photoId,
            itemId,
            uploadId: itemId,
            position,
            mediaType: mediaTypes[position],
            processedAt: now,
            ...dates,
          })),
        );
        await tx.insert(items).values({
          id: itemId,
          uploadId: itemId,
          sku,
          name: listing.title,
          listing: JSON.stringify(fields.listing),
          preparation: JSON.stringify(fields.preparation),
          shipping: JSON.stringify(fields.shipping),
          postWarnings: warnings.length ? JSON.stringify(warnings) : null,
          stage: "posted",
          postedAt: start > 0 && start <= now.getTime() ? new Date(start) : now,
          ebayListingId: id,
          ebayOfferId: job.offerId,
          imageUrls: JSON.stringify(urls),
          uploadedPhotoIds: JSON.stringify(photoIds),
          ...dates,
        });
        await save({ step: "done", snapshot: "{}" });
        return { sku, itemId, warnings };
      } else throw new ImportError("Unknown import step.");
    });
    if (result instanceof ConversionRefused) throw result;
    if (result) return result;
  }
}
