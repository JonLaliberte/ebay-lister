import type { WireImage } from "./images";
import type { ListingResult } from "./types";

/** Capture the exact images sent to the writer, after request-budget filtering. */
export function capturePhotoEvidence(listing: ListingResult, images: WireImage[]): ListingResult {
  if (!listing.evidence) return listing;
  return {
    ...listing,
    evidencePhotoIds: Object.fromEntries(Object.entries(listing.evidence).map(([name, indices]) => [
      name,
      indices.map((n) => images[n - 1]?.photoId).filter((id): id is string => Boolean(id)),
    ])),
  };
}

/** Legacy drafts without stored IDs cannot safely be mapped to today's selection. */
export function evidencePhotoNumbers(listing: ListingResult, name: string, photoIds: string[]): number[] {
  if (!listing.evidence?.[name]?.length) return [];
  return (listing.evidencePhotoIds?.[name] ?? [])
    .map((id) => photoIds.indexOf(id) + 1)
    .filter((n) => n > 0);
}
