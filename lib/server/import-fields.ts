import { z } from "zod";
import { ebayConditionPatch } from "@/lib/condition-grade";
import { categoryConditions } from "@/lib/ebay/category-conditions";
import { EBAY_MARKETPLACE_ID } from "@/lib/ebay/config";
import { validateAspects } from "@/lib/ebay/draft";
import {
  ImportError,
  type Detail,
  type ImportProvider,
} from "@/lib/ebay/import";
import { signReview } from "@/lib/review";
import type { ListingResult, PreparedCategory } from "@/lib/types";
import { listingSchema, shippingSchema } from "@/lib/validation";

// Retain the Trading values before migration. Converted offers can omit
// policy IDs, even when all three were present in SellerProfiles.
export function tradingFields(item: Detail) {
  const p = item.SellerProfiles;
  const pkg = item.ShippingPackageDetails;
  const metric = pkg?.MeasurementUnit === "Metric";
  const major = Number(pkg?.WeightMajor ?? 0),
    minor = Number(pkg?.WeightMinor ?? 0);
  const scale = metric ? 2.54 : 1;
  const best = item.BestOfferDetails?.BestOfferEnabled;
  return {
    startTime: item.ListingDetails?.StartTime,
    fulfillmentPolicyId: p?.SellerShippingProfile?.ShippingProfileID,
    paymentPolicyId: p?.SellerPaymentProfile?.PaymentProfileID,
    returnPolicyId: p?.SellerReturnProfile?.ReturnProfileID,
    weightOz:
      (metric ? (major * 1000 + minor) / 28.349523125 : major * 16 + minor) ||
      undefined,
    lengthIn: Number(pkg?.PackageLength) / scale || undefined,
    widthIn: Number(pkg?.PackageWidth) / scale || undefined,
    heightIn: Number(pkg?.PackageDepth) / scale || undefined,
    quantity:
      item.Quantity !== undefined
        ? Number(item.Quantity) - Number(item.SellingStatus.QuantitySold ?? 0)
        : undefined,
    bestOfferEnabled: best === undefined ? undefined : best === "true",
    conditionName: item.ConditionDisplayName,
  };
}
export type TradingFields = ReturnType<typeof tradingFields>;

const count = z.number().int().nonnegative();
const stockSchema = z.object({
  sku: z.string(),
  condition: z.string().optional(),
  conditionDescription: z.string().optional(),
  availability: z
    .object({
      shipToLocationAvailability: z
        .object({ quantity: count.optional() })
        .optional(),
    })
    .optional(),
  product: z
    .object({
      brand: z.string().optional(),
      aspects: z.record(z.string(), z.array(z.string())).optional(),
    })
    .optional(),
  packageWeightAndSize: z
    .object({
      weight: z.object({ unit: z.string(), value: z.number() }).optional(),
      dimensions: z
        .object({
          unit: z.string(),
          length: z.number(),
          width: z.number(),
          height: z.number(),
        })
        .optional(),
    })
    .optional(),
});
const saleSchema = z.object({
  sku: z.string(),
  offerId: z.string(),
  marketplaceId: z.literal(EBAY_MARKETPLACE_ID),
  status: z.literal("PUBLISHED"),
  format: z.literal("FIXED_PRICE"),
  listing: z.object({
    listingId: z.string(),
    // A published GTC listing can stay on the active list at zero quantity.
    // Keep the live-edit guard separate from this read-only import check.
    listingStatus: z.enum(["ACTIVE", "OUT_OF_STOCK"]).optional(),
  }),
  categoryId: z.string().optional(),
  merchantLocationKey: z.string(),
  availableQuantity: count.optional(),
  listingPolicies: z
    .object({
      fulfillmentPolicyId: z.string().optional(),
      paymentPolicyId: z.string().optional(),
      returnPolicyId: z.string().optional(),
      bestOfferTerms: z
        .object({ bestOfferEnabled: z.boolean().optional() })
        .optional(),
    })
    .optional(),
});
const ounces: Record<string, number> = {
  OUNCE: 1,
  POUND: 16,
  GRAM: 1 / 28.349523125,
  KILOGRAM: 1000 / 28.349523125,
};
const inches: Record<string, number> = { INCH: 1, CENTIMETER: 1 / 2.54 };
const rounded = (n: number) => Math.round(n * 1000) / 1000;

export async function importedFields(
  api: ImportProvider,
  id: string,
  sku: string,
  offerId: string,
  source: ListingResult,
  trading: TradingFields,
) {
  const warnings: string[] = [];
  const records = await api
    .converted(sku, offerId)
    .catch(() => ({ inventory: null, offer: null }));
  const stock = stockSchema.safeParse(records.inventory),
    sale = saleSchema.safeParse(records.offer);
  const verified =
    stock.success &&
    sale.success &&
    stock.data.sku === sku &&
    sale.data.sku === sku &&
    sale.data.offerId === offerId &&
    sale.data.listing.listingId === id;
  if (!verified)
    warnings.push(
      "Could not verify the converted records. Check the listing and shipping on eBay before editing.",
    );
  // Only use the saved Personal snapshot if the returned identity is uncertain.
  const inventory: Partial<z.infer<typeof stockSchema>> = verified
    ? stock.data
    : {};
  const offer: Partial<z.infer<typeof saleSchema>> = verified ? sale.data : {};
  const categoryId = offer.categoryId ?? source.category_id;
  if (!categoryId || (source.category_id && categoryId !== source.category_id))
    throw new ImportError("Check the converted category on eBay.");
  const { aspects, ids } = await api
    .category(categoryId)
    .catch(() => ({ aspects: [], ids: new Set<number>() }));
  if (!ids.size)
    warnings.push(
      "Category conditions were unavailable. Verify the current condition on eBay.",
    );
  const conditions = categoryConditions(ids);
  const value = inventory.condition ?? source.ebay_condition;
  if (value && !conditions.some((c) => c.value === value))
    conditions.push({
      value,
      label: trading.conditionName || value.replaceAll("_", " "),
    });
  const specificValues = {
    ...Object.fromEntries(
      Object.entries(source.item_specifics ?? {}).map(([k, v]) => [
        k,
        v.split(" | "),
      ]),
    ),
    ...inventory.product?.aspects,
  };
  const specifics = Object.fromEntries(
    Object.entries(specificValues).map(([k, v]) => [k, v.join(" | ")]),
  );
  const policy = offer.listingPolicies;
  const pkg = inventory.packageWeightAndSize;
  const w = pkg?.weight,
    d = pkg?.dimensions;
  const weight =
    w && ounces[w.unit] ? w.value * ounces[w.unit] : trading.weightOz;
  const dims =
    d && inches[d.unit]
      ? [d.length, d.width, d.height].map((n) => n * inches[d.unit])
      : [trading.lengthIn, trading.widthIn, trading.heightIn];
  const candidate = {
    fulfillmentPolicyId:
      policy?.fulfillmentPolicyId ?? trading.fulfillmentPolicyId,
    paymentPolicyId: policy?.paymentPolicyId ?? trading.paymentPolicyId,
    returnPolicyId: policy?.returnPolicyId ?? trading.returnPolicyId,
    locationKey: offer.merchantLocationKey,
    weightOz: weight ? rounded(weight) : undefined,
    ...(dims.every((n) => n && n > 0)
      ? {
          lengthIn: rounded(dims[0]!),
          widthIn: rounded(dims[1]!),
          heightIn: rounded(dims[2]!),
        }
      : {}),
  };
  let shipping = shippingSchema.safeParse(candidate);
  if (!shipping.success) {
    const invalid = new Set(shipping.error.issues.map((i) => i.path[0]));
    if (invalid.has("weightOz")) delete candidate.weightOz;
    if (["lengthIn", "widthIn", "heightIn"].some((k) => invalid.has(k))) {
      delete candidate.lengthIn;
      delete candidate.widthIn;
      delete candidate.heightIn;
    }
    shipping = shippingSchema.safeParse(candidate);
    warnings.push(
      shipping.success
        ? "Package measurements exceeded app limits. Check them on eBay."
        : "Shipping policies or location could not be saved. Check shipping on eBay.",
    );
  }
  const grade = value
    ? ebayConditionPatch(value, {}, conditions).condition
    : undefined;
  const enriched = {
    ...source,
    category_id: categoryId,
    ebay_condition: value,
    condition: grade,
    condition_notes: inventory.conditionDescription ?? source.condition_notes,
    item_specifics: specifics,
    brand: specifics.Brand || inventory.product?.brand,
    item_type: specifics.Type,
    color: specificValues.Color,
    size: specifics.Size,
    material: specifics.Material,
  };
  const parsed = listingSchema.safeParse(enriched);
  // The source passed validation before either eBay write. Revert just
  // the fields that Inventory expanded beyond the editor's limits.
  if (!parsed.success) {
    const keys = new Set(parsed.error.issues.map((i) => String(i.path[0])));
    for (const key of keys)
      Reflect.set(enriched, key, Reflect.get(source, key));
    warnings.push(
      "Check listing fields that exceeded app limits: " +
        [...keys].join(", ") +
        ".",
    );
  }
  const listing: ListingResult = parsed.success
    ? parsed.data
    : (listingSchema.safeParse(enriched).data ?? { ...source });
  listing.importedOffer = {
    marketplaceId: offer.marketplaceId ?? EBAY_MARKETPLACE_ID,
    quantity:
      offer.listing?.listingStatus === "OUT_OF_STOCK"
        ? 0
        : (offer.availableQuantity ??
          inventory.availability?.shipToLocationAvailability?.quantity ??
          trading.quantity),
    bestOfferEnabled:
      policy?.bestOfferTerms?.bestOfferEnabled ?? trading.bestOfferEnabled,
  };
  const expiresAt = Date.now() + 23 * 3600_000;
  const preparation: PreparedCategory = {
    categoryId,
    categoryName: source.category || "Category " + categoryId,
    aspects,
    conditions,
    expiresAt,
    signature: signReview(categoryId, expiresAt),
    issues: validateAspects(specificValues, aspects),
  };
  return { listing, preparation, shipping: shipping.data, warnings };
}
