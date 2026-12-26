import { formatSku } from "@/lib/sku";
export { formatSku } from "@/lib/sku";
import { isAllowedModel, REVIEW_MODEL } from "@/lib/models";
import { eq, sql } from "drizzle-orm";
import { getDb } from "./db";
import { fromJson, toJson } from "./json";
import { ebayImports, items, settings } from "./schema";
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
  const model =
    (await getSetting<string | null>("review_model", null)) ?? REVIEW_MODEL;
  return model !== "off" && isAllowedModel(model) ? model : null;
}

const SKU_KEY = "next_sku_number";

// Hands out the next SKU. The counter row is locked for the length of the
// transaction, so concurrent callers queue behind each other and never share
// a number. eBay's Inventory API keys items by SKU, so a duplicate would
// overwrite an earlier listing.
export async function allocateSku(
  reservation?: Omit<typeof ebayImports.$inferInsert, "sku">,
): Promise<string> {
  const db = getDb();
  // Create the counter outside the transaction: concurrent INSERT IGNOREs
  // inside it would each hold a shared lock and then deadlock on the upgrade.
  await db
    .insert(settings)
    .ignore()
    .values({ key: SKU_KEY, value: "1", updatedAt: new Date() });
  return withDeadlockRetry(() =>
    db.transaction(async (tx) => {
      const next = await nextSkuNumber(tx, true);
      await tx
        .update(settings)
        .set({ value: String(next + 1), updatedAt: new Date() })
        .where(eq(settings.key, SKU_KEY));
      const sku = formatSku(next);
      if (reservation)
        await tx.insert(ebayImports).values({ ...reservation, sku });
      return sku;
    }),
  );
}

export async function nextSkuNumber(db = getDb(), lock = false) {
  const query = db
    .select({ value: settings.value })
    .from(settings)
    .where(eq(settings.key, SKU_KEY));
  const [row] = await (lock ? query.for("update") : query);
  // A restored counter may lag either posted items or unfinished imports.
  const [existing] = await db
    .select({
      n: sql<number>`MAX(CAST(SUBSTRING(${items.sku}, 10) AS UNSIGNED))`,
    })
    .from(items)
    .where(sql`${items.sku} LIKE 'Personal-%'`);
  const [reserved] = await db
    .select({
      n: sql<number>`MAX(CAST(SUBSTRING(${ebayImports.sku}, 10) AS UNSIGNED))`,
    })
    .from(ebayImports);
  return Math.max(
    fromJson<number>(row?.value, 1),
    Number(existing.n ?? 0) + 1,
    Number(reserved.n ?? 0) + 1,
  );
}
