import type { Detail, ImportProvider } from "@/lib/ebay/import";
import sharp from "sharp";

export function fakeImport(
  records = new Map<string, Record<string, unknown>>(),
) {
  const listings: Detail[] = [
    " Personal ",
    "personal",
    "STORE-77",
    "Personal-0003",
    "",
  ].map((SKU, index) => ({
    ItemID: String(220000000000 + index),
    SKU,
    Title: ["Brass desk lamp", "Oak stool", "Store stock", "Numbered", "Empty"][
      index
    ],
    Site: "US",
    PrimaryCategory: { CategoryID: "625", CategoryName: "Lighting" },
    ConditionID: "3000",
    ConditionDisplayName: "Used",
    Quantity: "1",
    BestOfferDetails: { BestOfferEnabled: "false" },
    ShippingPackageDetails: { WeightMajor: "1", WeightMinor: "0" },
    ListingType: index === 1 ? "Chinese" : "FixedPriceItem",
    ListingDuration: "GTC",
    Location: "Boston",
    AutoPay: "true",
    SellingStatus: { ListingStatus: "Active", CurrentPrice: "22.50" },
    SellerProfiles: {
      SellerPaymentProfile: { PaymentProfileID: "1" },
      SellerReturnProfile: { ReturnProfileID: "2" },
      SellerShippingProfile: { ShippingProfileID: "3" },
    },
    Description: "Good condition",
    PictureDetails: { PictureURL: ["https://i.ebayimg.com/fake/lamp.jpg"] },
  }));
  const find = (id: string) => listings.find((i) => i.ItemID === id)!;
  const api: ImportProvider = {
    async active(accept) {
      return listings
        .filter(
          (i) =>
            i.SellingStatus.ListingStatus === "Active" &&
            accept(i.ItemID, i.SKU),
        )
        .map((i) => ({ id: i.ItemID, sku: i.SKU }));
    },
    async get(id) {
      return structuredClone(find(id));
    },
    async photo() {
      return sharp({
        create: { width: 30, height: 30, channels: 3, background: "gold" },
      })
        .jpeg()
        .toBuffer();
    },
    async offer(sku, id) {
      const offer = records.get("offer/" + id);
      if (offer?.sku === sku) return id;
      if (records.has("inventory_item/" + sku)) throw new Error("SKU conflict");
      return null;
    },
    async revise(id, sku) {
      find(id).SKU = sku;
    },
    async category() {
      return { ids: new Set([1000, 1500, 3000, 7000]), aspects: [] };
    },
    async converted(sku, offerId) {
      return {
        inventory: records.get("inventory_item/" + sku),
        offer: records.get("offer/" + offerId),
      };
    },
    async migrate(id, sku) {
      const item = find(id);
      records.set("inventory_item/" + sku, {
        sku,
        product: { title: item.Title, description: item.Description },
      });
      records.set("offer/" + id, {
        sku,
        offerId: id,
        merchantLocationKey: "import-location",
        marketplaceId: "EBAY_US",
        format: "FIXED_PRICE",
        status: "PUBLISHED",
        listing: { listingId: id, listingStatus: "ACTIVE" },
        pricingSummary: {
          price: { currency: "USD", value: item.SellingStatus.CurrentPrice },
        },
      });
      return id;
    },
  };
  return { api, listings };
}
