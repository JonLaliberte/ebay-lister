import { isAllowedModel, REVIEW_MODEL } from "@/lib/models";
import { eq, sql } from "drizzle-orm";
import { getDb } from "./db";
import { fromJson, toJson } from "./json";
import { items, settings } from "./schema";
import { withDeadlockRetry } from "./tx";

// Small server-side key/value store. Values are JSON in a longtext column.
// Keys in use: next_sku_number, sort_model, analysis_model, queue_paused_reason.

export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const [row] = await getDb()
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, key))
    .limit(1);
  return row ? fromJson<T>(row.value, fallback) : fallback;
}

export async function setSetting(key: string, value: unknown): Promise<void> {
  const json = toJson(value) ?? "null";
  const now = new Date();
  await getDb()
    .insert(settings)
    .values({ key, value: json, updatedAt: now })
    .onDuplicateKeyUpdate({ set: { value: json, updatedAt: now } });
}

export async function reviewModel(): Promise<string | null> {
  const model = (await getSetting<string | null>("review_model", null)) ?? REVIEW_MODEL;
  return model !== "off" && isAllowedModel(model) ? model : null;
}

const SKU_KEY = "next_sku_number";

// "Personal-0001" … "Personal-9999", then "Personal-10000" onward (padding is a
// minimum width, never a cap).
export function formatSku(n: number): string {
  return `Personal-${String(n).padStart(4, "0")}`;
}

// Hands out the next SKU. The counter row is locked for the length of the
// transaction, so concurrent callers queue behind each other and never share
// a number. eBay's Inventory API keys items by SKU, so a duplicate would
// overwrite an earlier listing.
export async function allocateSku(): Promise<string> {
  const db = getDb();
  // Create the counter outside the transaction: concurrent INSERT IGNOREs
  // inside it would each hold a shared lock and then deadlock on the upgrade.
  await db
    .insert(settings)
    .ignore()
    .values({ key: SKU_KEY, value: "1", updatedAt: new Date() });
  return withDeadlockRetry(() =>
    db.transaction(async (tx) => {
      const [row] = await tx
        .select({ value: settings.value })
        .from(settings)
        .where(eq(settings.key, SKU_KEY))
        .for("update");
      const n = fromJson<number>(row?.value, 1);
      // The counter can fall behind the items table — e.g. it was reset or
      // rewound (a partial restore, a manual edit) while items.sku rows
      // allocated after that point still exist — so never hand out a number
      // an existing item already has: eBay's Inventory API keys listings by
      // SKU, so it would collide with that item's live listing. Computed in
      // the same transaction as the counter bump, under the same lock, so no
      // concurrent caller can slip an item in between this read and the
      // write below. This does NOT cover a full database restore (the items
      // rows revert along with the counter, so numbers issued after the
      // backup can be handed out again) or listings created outside this app
      // under a Personal-N SKU; post_item's alreadyListed handling is what
      // catches those.
      const [maxRow] = await tx
        .select({
          maxExisting: sql<number>`COALESCE(MAX(CAST(SUBSTRING(${items.sku}, 10) AS UNSIGNED)), 0)`,
        })
        .from(items)
        .where(sql`${items.sku} LIKE 'Personal-%'`);
      // MariaDB drivers can hand aggregate results back as strings; Number()
      // normalizes either way (mirrors queue.ts's countActiveJobs).
      const maxExisting = Number(maxRow?.maxExisting ?? 0);
      const next = Math.max(n, maxExisting + 1);
      await tx
        .update(settings)
        .set({ value: String(next + 1), updatedAt: new Date() })
        .where(eq(settings.key, SKU_KEY));
      return formatSku(next);
    }),
  );
}
