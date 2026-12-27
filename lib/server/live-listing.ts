import type { Engagement } from "@/lib/ebay/engagement";
import { postedEngagement } from "./posted-engagement";
import { listingAdvice, compSearchKey } from "@/lib/price-drop";
import { isPersonalSku } from "@/lib/sku";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { descriptionToHtml } from "@/lib/description";
import { EBAY_CURRENCY, EBAY_MARKETPLACE_ID } from "@/lib/ebay/config";
import { LiveListingError, SAFE_PACKAGE_TYPE, validListingPrice } from "@/lib/ebay/publish";
import { listingSchema, shippingSchema } from "@/lib/validation";
import { getDb } from "./db";
import { getItemRow, ItemBusyError, ItemConflictError, ItemNotFoundError, StageError } from "./items";
import { toJson } from "./json";
import { getProviders, type Providers } from "./providers";
import { items } from "./schema";
import { liveVersion, toItemView } from "./views";
import type { ItemView } from "@/lib/types";

const editRequest = z.strictObject({
  liveVersion: z.string().length(64),
  listing: listingSchema.extend({ estimates: z.record(z.string(), z.number()).optional() }),
  shipping: shippingSchema.optional(),
  confirm: z.string().length(64).optional(),
});
export const liveRequest = z.union([
  editRequest,
  editRequest.pick({ liveVersion: true, confirm: true }).extend({ lowerTo: z.number().positive() }),
]);
type Request = z.infer<typeof liveRequest>;

// Keep all unknown fields, including nested ones. Only response metadata
// is stripped when constructing each replacement body.
const inventorySchema = z.looseObject({
  sku: z.string(),
  availability: z
    .looseObject({
      pickupAtLocationAvailability: z.array(z.looseObject({})).optional(),
      shipToLocationAvailability: z.looseObject({
        availabilityDistributions: z.array(z.looseObject({})).optional(),
      }).optional(),
    })
    .optional(),
  product: z.looseObject({
    title: z.string(),
    description: z.string().optional(),
    aspects: z.record(z.string(), z.array(z.string())).optional(),
  }),
  packageWeightAndSize: z
    .looseObject({
      weight: z.looseObject({ unit: z.string(), value: z.number() }).optional(),
      dimensions: z.looseObject({ unit: z.string() }).optional(),
    })
    .optional(),
});
const offerSchema = z.looseObject({
  sku: z.string(),
  offerId: z.string(),
  marketplaceId: z.literal(EBAY_MARKETPLACE_ID),
  format: z.literal("FIXED_PRICE"),
  status: z.literal("PUBLISHED"),
  listing: z.looseObject({ listingId: z.string(), listingStatus: z.literal("ACTIVE").optional() }),
  pricingSummary: z.looseObject({ price: z.looseObject({ currency: z.string(), value: z.string() }) }),
  listingPolicies: z.looseObject({}).optional(),
});

export async function planLiveUpdate(
  item: ItemView,
  offerId: string,
  request: Request,
  provider: Providers,
  token: string,
  engagement?: Engagement,
) {
  if (!isPersonalSku(item.sku)) throw new LiveListingError("Only Personal listings can be updated.");
  const [inventory, offer] = await Promise.all([
    provider.liveRecord(token, "inventory_item", item.sku).then((v) => inventorySchema.safeParse(v)),
    provider.liveRecord(token, "offer", offerId).then((v) => offerSchema.safeParse(v)),
  ]);
  if (
    !inventory.success ||
    !offer.success ||
    inventory.data.sku !== item.sku ||
    offer.data.sku !== item.sku ||
    offer.data.offerId !== offerId ||
    offer.data.listing.listingId !== item.listingId
  )
    throw new LiveListingError(
      "Could not verify both records for this active listing. Check it on eBay before retrying.",
    );

  // Never echo a quantity snapshot over a sale that happened after the GET.
  // Omit empty containers but retain unrelated availability settings.
  const { sku, locale, groupIds, ...stock } = inventory.data;
  const ship = stock.availability?.shipToLocationAvailability;
  if (ship) {
    delete ship.allocationByFormat;
    delete ship.quantity;
    for (const location of ship.availabilityDistributions ?? []) delete location.quantity;
    if (!Object.keys(ship).length) delete stock.availability!.shipToLocationAvailability;
  }
  for (const location of stock.availability?.pickupAtLocationAvailability ?? []) delete location.quantity;
  if (stock.availability && !Object.keys(stock.availability).length) delete stock.availability;
  const {
    sku: offerSku,
    marketplaceId,
    format,
    status,
    listing,
    offerId: id,
    listingDuration,
    listingStartDate,
    availableQuantity,
    ...sale
  } = offer.data;
  const before = item.listing!;
  const drop = "lowerTo" in request;
  if (drop && (listingAdvice(item, engagement)?.price !== request.lowerTo ||
      Number(sale.pricingSummary.price.value) !== Number(before.suggested_price)))
    throw new LiveListingError("The suggestion or eBay price changed. Reload and check the price again.");
  const after = drop ? { ...before, suggested_price: request.lowerTo } : request.listing;
  const changes: { field: string; from: string; to: string }[] = [];
  const dirty = new Set<"inventory_item" | "offer">();
  const change = (
    kind: "inventory_item" | "offer",
    obj: Record<string, unknown>,
    key: string,
    value: unknown,
    field: string,
  ) => {
    const display = (v: unknown) =>
      Array.isArray(v) ? v.join(" | ") : typeof v === "object" && v ? JSON.stringify(v) : String(v ?? "");
    const old = Object.hasOwn(obj, key) ? obj[key] : undefined;
    changes.push({ field, from: display(old), to: display(value) });
    if (JSON.stringify(old) === JSON.stringify(value)) return;
    dirty.add(kind);
    if (value === undefined) delete obj[key];
    else obj[key] = value;
  };

  if (after.title !== before.title) {
    if (after.title.length > 80) throw new LiveListingError("Shorten the title to 80 characters.");
    change("inventory_item", stock.product, "title", after.title, "Title");
  }
  if (after.description !== before.description) {
    if (!after.description.trim()) throw new LiveListingError("Enter a description.");
    change("inventory_item", stock.product, "description", after.description, "Description");
    change(
      "offer",
      sale,
      "listingDescription",
      descriptionToHtml(after.description),
      "Offer description (HTML)",
    );
  }
  if (
    after.suggested_price !== before.suggested_price &&
    Number(after.suggested_price) !== Number(before.suggested_price)
  ) {
    const price = validListingPrice(after.suggested_price);
    if (!price || price !== Number(after.suggested_price))
      throw new LiveListingError("Enter a positive price with up to two decimal places.");
    if (sale.pricingSummary.price.currency !== EBAY_CURRENCY)
      throw new LiveListingError("The listing currency does not match this store.");
    change("offer", sale.pricingSummary.price, "value", price.toFixed(2), "Price (" + EBAY_CURRENCY + ")");
  }
  if (before.ebay_condition !== after.ebay_condition) {
    if (!item.preparation?.conditions.some((c) => c.value === after.ebay_condition))
      throw new LiveListingError("Choose a condition for this category.");
    change("inventory_item", stock, "condition", after.ebay_condition, "Condition");
  }
  if (before.condition_notes !== after.condition_notes)
    change("inventory_item", stock, "conditionDescription", after.condition_notes ?? "", "Condition notes");

  const old = before.item_specifics ?? {};
  const next = after.item_specifics ?? {};
  for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
    if (old[key] === next[key]) continue;
    if (Object.hasOwn(Object.prototype, key)) throw new LiveListingError("Choose a different specific name.");
    const values = next[key]
      ?.split(" | ")
      .map((v) => v.trim())
      .filter(Boolean);
    change("inventory_item", (stock.product.aspects ??= {}), key, values?.length ? values : undefined, key);
    if (key === "Brand" && stock.product.brand !== undefined)
      change("inventory_item", stock.product, "brand", values?.[0], "Product brand");
  }

  const shipping = drop ? undefined : request.shipping;
  if (shipping) {
    const prev = item.shipping ?? {};
    const policies = [
      ["fulfillmentPolicyId", "Shipping policy"],
      ["paymentPolicyId", "Payment policy"],
      ["returnPolicyId", "Return policy"],
    ] as const;
    // Converted offers can omit IDs saved from Trading. When editing this
    // group, preview every missing member and preserve fresh remote values.
    if (policies.some(([key]) => prev[key] !== shipping[key])) {
      const current = (sale.listingPolicies ??= {});
      for (const [key, label] of policies)
        if (prev[key] !== shipping[key] || !current[key])
          change("offer", current, key, shipping[key], label);
    }
    if (shipping.locationKey !== prev.locationKey)
      change("offer", sale, "merchantLocationKey", shipping.locationKey, "Shipping origin");
    if (shipping.weightOz !== prev.weightOz) {
      const pkg = (stock.packageWeightAndSize ??= { packageType: SAFE_PACKAGE_TYPE });
      if (pkg.weight && pkg.weight.unit !== "OUNCE")
        throw new LiveListingError("Check the package weight units on eBay.");
      if (shipping.weightOz === undefined)
        change("inventory_item", pkg, "weight", undefined, "Remove package weight");
      else
        change(
          "inventory_item",
          (pkg.weight ??= { unit: "OUNCE", value: 0 }),
          "value",
          shipping.weightOz,
          "Weight (oz)",
        );
    }
    const dimensions = ["length", "width", "height"] as const;
    const resizing = dimensions.some((k) => shipping[`${k}In`] !== prev[`${k}In`]);
    for (const key of dimensions) {
      const field = `${key}In` as const;
      if (!resizing || (shipping[field] === prev[field] && stock.packageWeightAndSize?.dimensions?.[key] != null)) continue;
      const pkg = (stock.packageWeightAndSize ??= { packageType: SAFE_PACKAGE_TYPE });
      if (pkg.dimensions && pkg.dimensions.unit !== "INCH")
        throw new LiveListingError("Check the package dimensions on eBay.");
      if (shipping[field] === undefined) {
        change("inventory_item", pkg, "dimensions", undefined, "Remove dimensions");
        break;
      }
      change("inventory_item", (pkg.dimensions ??= { unit: "INCH" }), key, shipping[field], key + " (in)");
    }
  }
  if (!changes.length) throw new LiveListingError("Edit a listing field first.");
  const confirmation = createHash("sha256")
    .update(JSON.stringify([sku, id, listing.listingId, changes]))
    .digest("hex");
  if (request.confirm) {
    if (confirmation !== request.confirm)
      throw new LiveListingError("The values on eBay changed. Preview the update again.");
    let inventoryWritten = false;
    try {
      if (dirty.has("inventory_item")) {
        await provider.liveRecord(token, "inventory_item", sku, stock);
        inventoryWritten = true;
      }
      if (dirty.has("offer")) await provider.liveRecord(token, "offer", id, sale);
    } catch (e) {
      const reason =
        e instanceof LiveListingError
          ? e.message
          : "Could not confirm the update. Check eBay before retrying.";
      throw new LiveListingError(
        (inventoryWritten ? "Inventory updated. Preview again to finish the offer. " : "") + reason,
      );
    }
  }
  return { changes, confirmation };
}

// Reject overlapping confirmations in this server without occupying a DB connection.
const confirming = new Set<string>();

export async function updateLiveListing(id: string, request: Request) {
  if (confirming.has(id)) throw new ItemBusyError();
  if (request.confirm) confirming.add(id);
  try {
    return await runUpdate(id, request);
  } finally {
    if (request.confirm) confirming.delete(id);
  }
}

async function runUpdate(id: string, request: Request) {
  const provider = getProviders();
  const token = await provider.ebayAccessToken();
  if (!token) throw new LiveListingError("Connect eBay in Settings before updating.");
  const row = await getItemRow(id);
  if (!row) throw new ItemNotFoundError("Listing not found.");
  if (liveVersion(row) !== request.liveVersion) throw new ItemConflictError();
  if (row.stage !== "posted" || !row.ebayListingId || !row.ebayOfferId || !row.listing)
    throw new StageError("This item has no linked live listing.");
  const item = toItemView(row, []);
  // Use the same cached eBay counts as the editor, never client-supplied traffic.
  // Read them before the final inventory and offer checks.
  const engagement = "lowerTo" in request && !listingAdvice(item) ? await postedEngagement() : undefined;
  const result = await planLiveUpdate(item, row.ebayOfferId, request, provider, token, engagement);
  if (request.confirm) {
    const saved = { ...item.listing! };
    if ("lowerTo" in request) {
      saved.suggested_price = request.lowerTo;
    } else for (const key of [
      "title",
      "description",
      "suggested_price",
      "ebay_condition",
      "condition_notes",
      "item_specifics",
      "brand",
      "size",
      "material",
      "item_type",
      "condition",
      "evidence",
      "evidencePhotoIds",
      "estimates",
    ] as const)
      Object.assign(saved, { [key]: request.listing[key] });
    if (Number(saved.suggested_price) !== Number(item.listing!.suggested_price))
      saved.priceChangedAt = new Date().toISOString();
    const searchChanged = compSearchKey(saved) !== compSearchKey(item.listing!);
    // The remote calls are complete. Check the version again in a short
    // local transaction so unrelated saves keep their own revision bumps.
    await getDb().transaction(async (tx) => {
      const [current] = await tx.select().from(items).where(eq(items.id, id)).for("update");
      if (!current || liveVersion(current) !== request.liveVersion)
        throw new LiveListingError(
          "eBay accepted the update, but the saved listing changed. Reload and check it on eBay.",
        );
      await tx
        .update(items)
        .set({
          compsStatus: searchChanged || (current.compsStatus === "loading" && toJson(saved) !== current.listing)
            ? "stale" : current.compsStatus,
          listing: toJson(saved),
          shipping: "shipping" in request && request.shipping ? toJson(request.shipping) : row.shipping,
          listingReview: item.listingReview ? toJson({ ...item.listingReview, stale: true }) : null,
          revision: current.revision + 1,
          updatedAt: new Date(),
        })
        .where(eq(items.id, id));
    });
  }
  return result;
}
