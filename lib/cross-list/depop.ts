import type { ListingResult } from "@/lib/types";
import { conditionKey, firstColor, listingPrice } from "./shared";

export const DEPOP_MAX_PHOTOS = 4;
const TITLE_LIMIT = 80;

// Keyed by the analysis prompt's broad `category` values (see lib/categories.ts).
const CATEGORY_MAP: Record<string, string> = {
  womens_top: "Tops",
  womens_dress: "Dresses",
  womens_skirt: "Skirts",
  womens_pants: "Trousers",
  womens_coat: "Jackets & Coats",
  womens_sweater: "Jumpers & Cardigans",
  womens_jeans: "Jeans",
  womens_clothing: "Tops",
  womens_shoes: "Shoes",
  mens_top: "Tops",
  mens_pants: "Trousers",
  mens_coat: "Jackets & Coats",
  mens_sweater: "Jumpers & Cardigans",
  mens_jeans: "Jeans",
  mens_clothing: "Tops",
  mens_shoes: "Shoes",
  handbag: "Bags & Purses",
  wallet: "Bags & Purses",
  jewelry: "Jewellery",
  scarf: "Accessories",
  belt: "Accessories",
  sunglasses: "Accessories",
  hat: "Accessories",
  accessory: "Accessories",
  doll: "Toys",
  toy: "Toys",
  board_game: "Toys",
  puzzle: "Toys",
  plush: "Toys",
  action_figure: "Toys",
  home_decor: "Home",
  kitchenware: "Home",
  glassware: "Home",
  pottery_ceramics: "Home",
  small_appliance: "Home",
  lighting: "Home",
  linens: "Home",
  book: "Books & Magazines",
  sporting_goods: "Sports & Outdoor",
  electronics: "Electronics & Tech",
  camera: "Electronics & Tech",
  audio: "Electronics & Tech",
  video_game: "Electronics & Tech",
  vinyl_record: "Music",
  cd: "Music",
  musical_instrument: "Music",
  art: "Art & Collectables",
  health_beauty: "Health & Beauty",
  trading_card: "Collectables & Memorabilia",
  sports_memorabilia: "Collectables & Memorabilia",
  coin: "Collectables & Memorabilia",
  stamp: "Collectables & Memorabilia",
  ephemera: "Collectables & Memorabilia",
  other: "Other",
};

const CONDITION_MAP: Record<string, string> = {
  NEW_WITH_TAGS: "New with tags",
  NEW_NO_TAGS: "New without tags",
  EXCELLENT: "Like new",
  VERY_GOOD: "Good",
  GOOD: "Good",
  FAIR: "Worn",
  FOR_PARTS_OR_NOT_WORKING: "Worn",
};

export interface DepopMapped {
  title: string;
  description: string;
  category: string;
  brand: string;
  size: string;
  condition: string;
  price?: number;
  color: string;
}

export function mapToDepop(listing: ListingResult): DepopMapped {
  return {
    title: listing.title.slice(0, TITLE_LIMIT),
    description: listing.description,
    category: CATEGORY_MAP[listing.category ?? ""] ?? CATEGORY_MAP.other,
    brand: listing.brand?.trim() || "Unbranded",
    size: listing.size?.trim() ?? "",
    condition: CONDITION_MAP[conditionKey(listing)] ?? "Good",
    price: listingPrice(listing),
    color: firstColor(listing),
  };
}
