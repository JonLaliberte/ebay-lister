import JSZip from "jszip";
import type { ListingResult } from "@/lib/types";

// Helpers shared by the Poshmark and Depop mappers. Both platforms are
// cross-listed by hand: we map the eBay draft into their field vocabulary and
// the seller copies each value into the platform's listing form.

// Condition keys match the values the listing editor's condition picker stores.
export function conditionKey(listing: ListingResult): string {
  return (listing.condition || "GOOD")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function firstColor(listing: ListingResult): string {
  const color = listing.color ?? listing.item_specifics?.Color;
  if (!color) return "";
  if (Array.isArray(color)) return (color[0] ?? "").trim();
  return color.split(/[/,|&]/)[0].trim();
}

// No invented defaults: a missing price stays missing, like the eBay flow.
export function listingPrice(listing: ListingResult): number | undefined {
  const raw = listing.suggested_price;
  const n = typeof raw === "string" ? parseFloat(raw) : raw;
  if (n === undefined || !Number.isFinite(n) || n <= 0) return undefined;
  return Math.round(n * 100) / 100;
}

// First `limit` photos (cover first) as a ZIP, numbered in listing order.
export async function photoZip(
  images: { mediaType: string; data: string }[],
  limit: number,
): Promise<Blob> {
  const zip = new JSZip();
  images.slice(0, limit).forEach((img, i) => {
    const ext = img.mediaType.includes("png") ? "png" : "jpg";
    zip.file(`photo_${String(i + 1).padStart(2, "0")}.${ext}`, img.data, {
      base64: true,
    });
  });
  return zip.generateAsync({ type: "blob" });
}
