import type { ListingResult } from "@/lib/types";
import { expectedDepartment } from "@/lib/category-selection";
import { conditionKey, firstColor, listingPrice } from "./shared";

export const POSHMARK_MAX_PHOTOS = 16;
const TITLE_LIMIT = 80;
const DESCRIPTION_LIMIT = 8000;
const MIN_PRICE = 3;

interface PoshmarkCategory {
  category: string;
  subcategory: string;
}

// Keyed by the analysis prompt's broad `category` values (see lib/categories.ts).
const CATEGORY_MAP: Record<string, PoshmarkCategory> = {
  womens_top: { category: "Women", subcategory: "Tops" },
  womens_dress: { category: "Women", subcategory: "Dresses" },
  womens_skirt: { category: "Women", subcategory: "Skirts" },
  womens_pants: { category: "Women", subcategory: "Pants & Jumpsuits" },
  womens_coat: { category: "Women", subcategory: "Jackets & Coats" },
  womens_sweater: { category: "Women", subcategory: "Sweaters" },
  womens_jeans: { category: "Women", subcategory: "Jeans" },
  womens_clothing: { category: "Women", subcategory: "Tops" },
  womens_shoes: { category: "Women", subcategory: "Shoes" },
  mens_top: { category: "Men", subcategory: "Tops" },
  mens_pants: { category: "Men", subcategory: "Pants" },
  mens_coat: { category: "Men", subcategory: "Jackets & Coats" },
  mens_sweater: { category: "Men", subcategory: "Sweaters" },
  mens_jeans: { category: "Men", subcategory: "Jeans" },
  mens_clothing: { category: "Men", subcategory: "Tops" },
  mens_shoes: { category: "Men", subcategory: "Shoes" },
  handbag: { category: "Women", subcategory: "Bags" },
  wallet: { category: "Women", subcategory: "Bags" },
  jewelry: { category: "Women", subcategory: "Jewelry" },
  scarf: { category: "Women", subcategory: "Accessories" },
  belt: { category: "Women", subcategory: "Accessories" },
  sunglasses: { category: "Women", subcategory: "Accessories" },
  hat: { category: "Women", subcategory: "Accessories" },
  accessory: { category: "Women", subcategory: "Accessories" },
  doll: { category: "Kids", subcategory: "Toys" },
  toy: { category: "Kids", subcategory: "Toys" },
  board_game: { category: "Kids", subcategory: "Toys" },
  puzzle: { category: "Kids", subcategory: "Toys" },
  plush: { category: "Kids", subcategory: "Toys" },
  action_figure: { category: "Kids", subcategory: "Toys" },
  home_decor: { category: "Home", subcategory: "Home Decor" },
  kitchenware: { category: "Home", subcategory: "Home Decor" },
  glassware: { category: "Home", subcategory: "Home Decor" },
  pottery_ceramics: { category: "Home", subcategory: "Home Decor" },
  small_appliance: { category: "Home", subcategory: "Home Decor" },
  lighting: { category: "Home", subcategory: "Home Decor" },
  linens: { category: "Home", subcategory: "Home Decor" },
  other: { category: "Other", subcategory: "Miscellaneous" },
};

// Accessory-type keys default to Women; the listing's Department moves them to Men.
const MENS_ACCESSORY: Record<string, string> = {
  Bags: "Bags",
  Jewelry: "Accessories",
  Accessories: "Accessories",
};

const CONDITION_MAP: Record<string, string> = {
  NEW_WITH_TAGS: "NWT",
  NEW_NO_TAGS: "NWOT",
  EXCELLENT: "Excellent",
  VERY_GOOD: "Good",
  GOOD: "Good",
  FAIR: "Fair",
  FOR_PARTS_OR_NOT_WORKING: "Fair",
};

export interface PoshmarkMapped {
  title: string;
  description: string;
  category: string;
  subcategory: string;
  brand: string;
  size: string;
  condition: string;
  price?: number;
  color: string;
}

export function mapToPoshmark(listing: ListingResult): PoshmarkMapped {
  let mapped = CATEGORY_MAP[listing.category ?? ""] ?? CATEGORY_MAP.other;
  if (
    mapped.category === "Women" &&
    MENS_ACCESSORY[mapped.subcategory] &&
    expectedDepartment(listing).startsWith("Men")
  )
    mapped = {
      category: "Men",
      subcategory: MENS_ACCESSORY[mapped.subcategory],
    };
  const price = listingPrice(listing);
  return {
    title: listing.title.slice(0, TITLE_LIMIT),
    description: listing.description.slice(0, DESCRIPTION_LIMIT),
    ...mapped,
    brand: listing.brand?.trim() || "Unbranded",
    size: listing.size?.trim() ?? "",
    condition: CONDITION_MAP[conditionKey(listing)] ?? "Good",
    // Poshmark rejects prices under $3.
    price: price === undefined ? undefined : Math.max(price, MIN_PRICE),
    color: firstColor(listing),
  };
}
