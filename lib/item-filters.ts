import { draftIssues } from "@/lib/client-review";
import { isEditable } from "@/lib/item-stage";
import type { ItemGroup, ItemView, PhotoView, UploadView } from "@/lib/types";

// Review issues shown before posting. The server re-signs an expired category
// receipt just before it publishes, so an old preparation is not something
// the owner has to fix.
export function clientIssues(item: ItemGroup): string[] {
  if (!item.preparation) return draftIssues(item);
  return draftIssues({
    ...item,
    preparation: { ...item.preparation, expiresAt: Number.MAX_SAFE_INTEGER },
  });
}

// Listing fields can change once the listing is written and until posting starts.
export function listingEditable(item: Pick<ItemView, "stage">): boolean {
  return item.stage === "ready" || item.stage === "post_error";
}

export function readyToPost(item: ItemView): boolean {
  return listingEditable(item) && clientIssues(item).length === 0;
}

// Items a photo can move into: not while writing or posting, not once posted.
export function moveTargets(items: ItemView[]): ItemView[] {
  return items.filter((i) => isEditable(i.stage));
}

// Personal-0009 sorts before Personal-10000.
export function compareItems(
  a: Pick<ItemView, "sku">,
  b: Pick<ItemView, "sku">,
): number {
  return a.sku.localeCompare(b.sku, "en", { numeric: true });
}

// Photos in no item (removed photos are already gone from state), grouped by
// upload in upload order.
export function inboxPhotos(photos: PhotoView[], uploadId?: string): PhotoView[] {
  return photos
    .filter(
      (p) =>
        p.itemId === null && (uploadId === undefined || p.uploadId === uploadId),
    )
    .sort(
      (a, b) =>
        a.uploadId.localeCompare(b.uploadId) ||
        a.position - b.position ||
        a.id.localeCompare(b.id),
    );
}

// Sorted uploads that still have items waiting at the grouping gate, oldest first.
export function uploadsNeedingReview(
  uploads: UploadView[],
  items: ItemView[],
): UploadView[] {
  const waiting = new Set(
    items.filter((i) => i.stage === "grouped").map((i) => i.uploadId),
  );
  return uploads
    .filter((u) => u.state === "sorted" && waiting.has(u.id))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

// A post that waits for an eBay connection says so in its error text.
export function needsEbayConnection(item: ItemGroup): boolean {
  return /connect ebay|ebay (is )?not connected/i.test(
    item.postError ?? item.error ?? "",
  );
}
