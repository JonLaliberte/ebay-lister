import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { XMLParser } from "fast-xml-parser";
import { z } from "zod";
import { boundedFetch } from "@/lib/network";
import { listingSchema } from "@/lib/validation";
import { EBAY_INV_BASE, EBAY_MARKETPLACE_ID } from "./config";
import {
  acceptedConditionIds,
  categoryAspects,
  type AspectMeta,
} from "./taxonomy";
import {
  CONDITION_ID_ENUM,
  liveRecord,
  ebayRequest,
  errorIds,
} from "./publish";

export class ImportError extends Error {}
export class ConversionRefused extends ImportError {}
function ebayMessage(errors: unknown) {
  return (Array.isArray(errors) ? errors : [errors])
    .map(
      (e) =>
        e?.LongMessage ||
        e?.ShortMessage ||
        [e?.message, e?.longMessage].filter(Boolean).join(" "),
    )
    .filter(Boolean)
    .join(" ");
}
function logged(error: ImportError) {
  console.error("[eBay import]", error.message);
  return error;
}
function plainDescription(html: string) {
  const stack: DefaultTreeAdapterMap["node"][] = [parseFragment(html)];
  const parts: string[] = [];
  while (stack.length) {
    const node = stack.pop()!;
    if ("value" in node) parts.push(node.value);
    if (
      ["script", "style", "head", "template", "noscript"].includes(
        node.nodeName,
      )
    )
      continue;
    if (
      [
        "br",
        "p",
        "li",
        "div",
        "tr",
        "hr",
        "section",
        "h1",
        "h2",
        "h3",
      ].includes(node.nodeName)
    )
      parts.push("\n");
    if ("childNodes" in node)
      for (let i = node.childNodes.length - 1; i >= 0; i--)
        stack.push(node.childNodes[i]);
  }
  return parts
    .join("")
    .replace(/\u00a0/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n/g, "\n")
    .trim();
}
export function personal(sku: unknown): sku is string {
  return typeof sku === "string" && sku.trim().toLowerCase() === "personal";
}

const strings = z
  .union([z.string(), z.array(z.string())])
  .transform((v) => [v].flat());
const detail = z.object({
  ItemID: z.string().regex(/^\d{1,32}$/),
  SKU: z.string(),
  Currency: z.string().optional(),
  Title: z.string(),
  SellingStatus: z.object({
    ListingStatus: z.string(),
    QuantitySold: z.string().optional(),
    CurrentPrice: z.string().optional(),
  }),
  Quantity: z.string().optional(),
  BestOfferDetails: z
    .object({ BestOfferEnabled: z.string().optional() })
    .optional(),
  ShippingPackageDetails: z
    .object({
      MeasurementUnit: z.string().optional(),
      WeightMajor: z.string().optional(),
      WeightMinor: z.string().optional(),
      PackageLength: z.string().optional(),
      PackageWidth: z.string().optional(),
      PackageDepth: z.string().optional(),
    })
    .optional(),
  ListingDetails: z.object({ StartTime: z.string().optional() }).optional(),
  ListingType: z.string().optional(),
  ListingDuration: z.string().optional(),
  Site: z.string().optional(),
  InventoryTrackingMethod: z.string().optional(),
  Variations: z.unknown().optional(),
  PrivateListing: z.string().optional(),
  AutoPay: z.string().optional(),
  Location: z.string().optional(),
  PostalCode: z.string().optional(),
  SellerProfiles: z
    .object({
      SellerPaymentProfile: z
        .object({ PaymentProfileID: z.string().optional() })
        .optional(),
      SellerShippingProfile: z
        .object({ ShippingProfileID: z.string().optional() })
        .optional(),
      SellerReturnProfile: z
        .object({ ReturnProfileID: z.string().optional() })
        .optional(),
    })
    .optional(),
  PictureDetails: z.object({ PictureURL: strings.optional() }).optional(),
  Description: z.string().optional(),
  ConditionID: z.string().optional(),
  ConditionDisplayName: z.string().optional(),
  ConditionDescription: z.string().optional(),
  PrimaryCategory: z
    .object({
      CategoryID: z.string().optional(),
      CategoryName: z.string().optional(),
    })
    .optional(),
  ItemSpecifics: z
    .object({
      NameValueList: z
        .array(z.object({ Name: z.string(), Value: strings }))
        .optional(),
    })
    .optional(),
});
export type Detail = z.output<typeof detail>;
export function inspect(i: Detail) {
  const reasons: string[] = [];
  if (i.ListingType !== "FixedPriceItem") reasons.push("Requires fixed price");
  if (i.ListingDuration !== "GTC") reasons.push("Requires Good ’Til Cancelled");
  if (i.InventoryTrackingMethod && i.InventoryTrackingMethod !== "ItemID")
    reasons.push("Tracked by SKU");
  if (i.Variations !== undefined)
    reasons.push("This importer only supports single-SKU listings");
  if (i.Site !== "US" || EBAY_MARKETPLACE_ID !== "EBAY_US")
    reasons.push("Only US listings are supported");
  if (i.PrivateListing && i.PrivateListing !== "false")
    reasons.push("Private listing");
  if (i.AutoPay !== "true")
    reasons.push(
      "Immediate payment is off or unconfirmed. eBay requires it on the payment policy to convert this listing",
    );
  if (!i.Location?.trim() && !i.PostalCode?.trim())
    reasons.push("Missing ZIP or city");
  const p = i.SellerProfiles;
  if (!p?.SellerPaymentProfile?.PaymentProfileID)
    reasons.push("Missing payment policy");
  if (!p?.SellerShippingProfile?.ShippingProfileID)
    reasons.push("Missing shipping policy");
  if (!p?.SellerReturnProfile?.ReturnProfileID)
    reasons.push("Missing return policy");
  const urls = i.PictureDetails?.PictureURL ?? [];
  if (!urls.length || urls.some((u) => !safePhoto(u)))
    reasons.push("Missing or unsupported eBay photos");
  const listing = listingSchema.safeParse({
    title: i.Title,
    description: plainDescription(i.Description ?? ""),
    suggested_price: Number(i.SellingStatus.CurrentPrice),
    category_id: i.PrimaryCategory?.CategoryID,
    category: i.PrimaryCategory?.CategoryName,
    ebay_condition: CONDITION_ID_ENUM[Number(i.ConditionID)],
    condition_notes: i.ConditionDescription,
    item_specifics: Object.fromEntries(
      (i.ItemSpecifics?.NameValueList ?? []).map((s) => [
        s.Name,
        s.Value.join(" | "),
      ]),
    ),
  });
  if (!listing.success)
    reasons.push("Listing details exceed app limits or are incomplete");
  return { reason: reasons.join(". "), listing: listing.data, urls };
}
function safePhoto(url: string) {
  try {
    return new URL(url).origin === "https://i.ebayimg.com";
  } catch {
    return false;
  }
}
type ActiveListing = {
  watchers?: number;
  id: string;
  sku: string;
  title?: string;
  price?: string;
  currency?: string;
};
export interface ImportProvider {
  active(
    accept: (id: string, sku: string) => boolean,
  ): Promise<ActiveListing[]>;
  get(id: string): Promise<Detail>;
  photo(url: string): Promise<Buffer>;
  offer(sku: string, id: string): Promise<string | null>;
  revise(id: string, sku: string): Promise<void>;
  converted(
    sku: string,
    offerId: string,
  ): Promise<{ inventory: unknown; offer: unknown }>;
  category(id: string): Promise<{ aspects: AspectMeta[]; ids: Set<number> }>;
  migrate(id: string, sku: string): Promise<string>;
}
const parser = new XMLParser({
  parseTagValue: false,
  trimValues: false,
  removeNSPrefix: true,
  isArray: (name, path) =>
    name === "NameValueList" ||
    (typeof path === "string" && path.endsWith(".ItemArray.Item")),
});
export function ebayImport(token: string): ImportProvider {
  async function trading(call: string, body: string) {
    const res = await boundedFetch("https://api.ebay.com/ws/api.dll", {
      method: "POST",
      cache: "no-store",
      headers: {
        "Content-Type": "text/xml",
        "X-EBAY-API-CALL-NAME": call,
        "X-EBAY-API-SITEID": "0",
        "X-EBAY-API-COMPATIBILITY-LEVEL": "1423",
        "X-EBAY-API-IAF-TOKEN": token,
      },
      // Match the Trading XML samples from byte zero. Without the declaration
      // the XML gateway can report a missing soapenv:Body closing tag.
      body: `<?xml version="1.0" encoding="utf-8"?>\n<${call}Request xmlns="urn:ebay:apis:eBLBaseComponents">${body}</${call}Request>`,
    });
    const data = parser.parse(await res.text())[call + "Response"];
    if (!res.ok || !["Success", "Warning"].includes(data?.Ack))
      throw logged(
        new ImportError(
          "eBay could not " +
            ({
              GetItem: "read this listing",
              GetMyeBaySelling: "load active listings",
              ReviseFixedPriceItem: "change the SKU",
            }[call] ?? call) +
            ". " +
            (ebayMessage(data?.Errors) || "Check the connection and retry."),
        ),
      );
    return data;
  }
  return {
    async active(accept) {
      const result: ActiveListing[] = [];
      for (let page = 1; ; page++) {
        const { ActiveList: list } = await trading(
          "GetMyeBaySelling",
          "<ActiveList><Include>true</Include><Pagination><EntriesPerPage>200</EntriesPerPage><PageNumber>" +
            page +
            "</PageNumber></Pagination></ActiveList>",
        );
        const pages = Number(list?.PaginationResult?.TotalNumberOfPages);
        if (!Number.isSafeInteger(pages) || pages < 0)
          throw new ImportError("Incomplete active listings response.");
        for (const entry of list.ItemArray?.Item ?? []) {
          if (
            typeof entry.ItemID === "string" &&
            /^\d{1,32}$/.test(entry.ItemID) &&
            typeof entry.SKU === "string" &&
            accept(entry.ItemID, entry.SKU)
          )
            result.push({
              id: entry.ItemID,
              sku: entry.SKU,
              // GetMyeBaySelling omits WatchCount when nobody watches the item.
              watchers: entry.WatchCount == null ? 0 :
                /^\d+$/.test(entry.WatchCount) ? Number(entry.WatchCount) : undefined,
              title: typeof entry.Title === "string" ? entry.Title : undefined,
              price:
                typeof entry.SellingStatus?.CurrentPrice === "string"
                  ? entry.SellingStatus.CurrentPrice
                  : undefined,
              currency:
                typeof entry.Currency === "string" ? entry.Currency : undefined,
            });
        }
        if (page >= pages) return result;
      }
    },
    async get(id) {
      const data = await trading(
        "GetItem",
        "<DetailLevel>ReturnAll</DetailLevel><ItemID>" +
          id +
          "</ItemID><IncludeItemSpecifics>true</IncludeItemSpecifics>",
      );
      return detail.parse(data.Item);
    },
    async photo(url) {
      if (!safePhoto(url)) throw new ImportError("Unsupported photo address.");
      const r = await boundedFetch(url, { redirect: "error" });
      if (!r.ok || !r.body)
        throw new ImportError("Could not download an eBay photo.");
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
        size += chunk.length;
        if (size > 25 * 1024 * 1024)
          throw new ImportError("Photo exceeds 25 MB.");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks);
    },
    async offer(sku, id) {
      const r = await ebayRequest(
        token,
        "GET",
        EBAY_INV_BASE + "/offer?sku=" + encodeURIComponent(sku),
      );
      if (r.ok) {
        const offers = r.json?.offers;
        const o = offers?.[0];
        if (
          offers?.length === 1 &&
          o.sku === sku &&
          o.listing?.listingId === id &&
          o.status === "PUBLISHED" &&
          o.marketplaceId === EBAY_MARKETPLACE_ID &&
          typeof o.offerId === "string" &&
          o.offerId
        )
          return o.offerId;
        if (r.json?.total !== 0)
          throw new ImportError(
            "Conflicting offer. Check eBay before resuming.",
          );
      } else if (r.status !== 404 && !errorIds(r).includes(25713))
        throw logged(
          new ImportError(
            "Cannot verify eBay offers. " + ebayMessage(r.json?.errors),
          ),
        );
      const stock = await ebayRequest(
        token,
        "GET",
        EBAY_INV_BASE + "/inventory_item/" + encodeURIComponent(sku),
      );
      if (
        stock.status === 404 ||
        (stock.status === 400 && errorIds(stock).includes(25702))
      )
        return null;
      throw logged(
        new ImportError(
          "Cannot confirm this SKU is free. Check eBay before resuming. " +
            ebayMessage(stock.json?.errors),
        ),
      );
    },
    async revise(id, sku) {
      const result = await trading(
        "ReviseFixedPriceItem",
        "<Item><ItemID>" + id + "</ItemID><SKU>" + sku + "</SKU></Item>",
      );
      if (result.ItemID !== id)
        throw new ImportError("Could not confirm the SKU change.");
    },
    async converted(sku, offerId) {
      const [inventory, offer] = await Promise.all([
        liveRecord(token, "inventory_item", sku),
        liveRecord(token, "offer", offerId),
      ]);
      return { inventory, offer };
    },
    async category(id) {
      const [aspects, ids] = await Promise.all([
        categoryAspects(id),
        acceptedConditionIds(id, token),
      ]);
      return { aspects, ids };
    },
    async migrate(id, sku) {
      const r = await ebayRequest(
        token,
        "POST",
        EBAY_INV_BASE + "/bulk_migrate_listing",
        {
          body: { requests: [{ listingId: id }] },
          extraHeaders: { "Content-Language": "en-US" },
        },
      );
      const entry = r.json?.responses?.[0];
      const pair = entry?.inventoryItems?.[0];
      const reason = ebayMessage(entry?.errors) || ebayMessage(r.json?.errors);
      if (reason && (entry?.statusCode >= 400 || !r.ok || !pair))
        throw logged(
          new ConversionRefused(
            "SKU changed on eBay, conversion refused: " + reason,
          ),
        );
      if (
        !r.ok ||
        entry?.listingId !== id ||
        entry.statusCode < 200 ||
        !(entry.statusCode < 300) ||
        entry.inventoryItems?.length !== 1 ||
        pair?.sku !== sku ||
        typeof pair.offerId !== "string" ||
        !pair.offerId
      )
        throw logged(
          new ImportError(
            "Conversion unconfirmed. The SKU may already have changed. Refresh and resume.",
          ),
        );
      return pair.offerId;
    },
  };
}
