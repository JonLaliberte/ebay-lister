import type { ListingResult } from "@/lib/types";
import { buildCompQuery, isNewGrade } from "./comp-query";

const EBAY_SEARCH_DOMAINS: Record<string, string> = {
  EBAY_AT: "ebay.at",
  EBAY_AU: "ebay.com.au",
  EBAY_BE: "benl.ebay.be",
  EBAY_CA: "ebay.ca",
  EBAY_CH: "ebay.ch",
  EBAY_DE: "ebay.de",
  EBAY_ES: "ebay.es",
  EBAY_FR: "ebay.fr",
  EBAY_GB: "ebay.co.uk",
  EBAY_HK: "ebay.com.hk",
  EBAY_IE: "ebay.ie",
  EBAY_IT: "ebay.it",
  EBAY_MOTORS_US: "ebay.com",
  EBAY_MY: "ebay.com.my",
  EBAY_NL: "ebay.nl",
  EBAY_PH: "ebay.ph",
  EBAY_PL: "ebay.pl",
  EBAY_SG: "ebay.com.sg",
  EBAY_TW: "ebay.com.tw",
  EBAY_US: "ebay.com",
};

export function buildEbaySearchLinks(listing: ListingResult, marketplaceId = "EBAY_US") {
  const title = listing.title?.trim();
  if (!title) return null;

  const domain = Object.hasOwn(EBAY_SEARCH_DOMAINS, marketplaceId)
    ? EBAY_SEARCH_DOMAINS[marketplaceId]
    : EBAY_SEARCH_DOMAINS.EBAY_US;
  const url = new URL(`https://www.${domain}/sch/i.html`);
  const query = buildCompQuery(listing);
  url.searchParams.set("_nkw", query.trim() ? query : title);
  if (listing.category_id) url.searchParams.set("_sacat", listing.category_id);

  const condition = listing.ebay_condition?.trim() || listing.condition?.trim();
  if (condition) {
    // eBay Advanced Search uses 3 for the New group and 4 for the Used group.
    url.searchParams.set("LH_ItemCondition", isNewGrade(condition) ? "3" : "4");
  }

  const active = url.href;
  url.searchParams.set("LH_Sold", "1");
  url.searchParams.set("LH_Complete", "1");
  return { active, sold: url.href };
}
