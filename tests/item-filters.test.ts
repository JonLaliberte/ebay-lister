import { describe, expect, it } from "vitest";
import { draftIssues } from "@/lib/client-review";
import {
  clientIssues,
  compareItems,
  inboxPhotos,
  listingEditable,
  moveTargets,
  needsEbayConnection,
  uploadsNeedingReview,
} from "@/lib/item-filters";
import type { ItemStage } from "@/lib/item-stage";
import type { ItemView, PhotoView, UploadView } from "@/lib/types";

const STAGES: ItemStage[] = [
  "grouped",
  "writing",
  "write_error",
  "ready",
  "posting",
  "post_error",
  "posted",
];
const item = (id: string, stage: ItemStage, over: Partial<ItemView> = {}): ItemView => ({
  id,
  sku: `Personal-${id}`,
  name: id,
  photoIds: ["p"],
  status: "idle",
  stage,
  uploadId: "u1",
  locationNote: "",
  revision: 0,
  updatedAt: "2026-09-26T10:00:00.000Z",
  ...over,
});
const photo = (id: string, over: Partial<PhotoView> = {}): PhotoView => ({
  id,
  uploadId: "u1",
  itemId: null,
  position: 0,
  mediaType: "image/jpeg",
  analysisSelected: true,
  previewUrl: `/api/photos/${id}/preview`,
  processed: true,
  ...over,
});
const upload = (id: string, over: Partial<UploadView> = {}): UploadView => ({
  id,
  state: "sorted",
  photoCount: 2,
  createdAt: "2026-09-26T09:00:00.000Z",
  updatedAt: "2026-09-26T09:00:00.000Z",
  ...over,
});

describe("stages", () => {
  it("allows listing edits only between writing and posting", () => {
    expect(STAGES.filter((s) => listingEditable({ stage: s }))).toEqual(["ready", "post_error"]);
  });

  it("offers only items that can take photos as move targets", () => {
    expect(moveTargets(STAGES.map((s) => item(s, s))).map((i) => i.stage)).toEqual([
      "grouped",
      "write_error",
      "ready",
      "post_error",
    ]);
  });
});

describe("clientIssues", () => {
  it("ignores an expired category receipt, which the server renews when posting", () => {
    const expired = item("a", "ready", {
      status: "done",
      listing: {
        title: "Wool coat",
        description: "Warm.",
        suggested_price: 40,
        category_id: "57988",
        ebay_condition: "USED_EXCELLENT",
      },
      preparation: {
        categoryId: "57988",
        categoryName: "Coats",
        aspects: [],
        conditions: [{ value: "USED_EXCELLENT", label: "Excellent" }],
        expiresAt: Date.now() - 60_000,
        signature: "sig",
        issues: [],
      },
    });
    expect(draftIssues(expired)).toContain("Prepare this category before publishing.");
    expect(clientIssues(expired)).not.toContain("Prepare this category before publishing.");
  });

  it("holds a listing with review flags until they are dismissed", () => {
    const flagged = item("a", "ready", {
      status: "done",
      listing: {
        title: "Laptop",
        description: "Works.",
        suggested_price: 200,
        review_flags: ["Crack across the lower left corner of the screen."],
      },
    });
    const flag = "Review the flagged defects, then dismiss them.";
    expect(clientIssues(flagged)).toContain(flag);
    flagged.listing!.review_flags = [];
    expect(clientIssues(flagged)).not.toContain(flag);
  });

  it("keeps the other review issues", () => {
    expect(clientIssues(item("a", "ready"))).toEqual(["Generate a draft first."]);
  });
});

describe("lists", () => {
  it("sorts SKUs by number", () => {
    const skus = ["Personal-10000", "Personal-0010", "Personal-0009"].map((sku) => ({ sku }));
    expect(skus.sort(compareItems).map((i) => i.sku)).toEqual([
      "Personal-0009",
      "Personal-0010",
      "Personal-10000",
    ]);
  });

  it("lists photos in no item, optionally for one upload", () => {
    const photos = [
      photo("b", { position: 1 }),
      photo("a", { position: 0 }),
      photo("in-item", { itemId: "x" }),
      photo("other", { uploadId: "u2" }),
    ];
    expect(inboxPhotos(photos).map((p) => p.id)).toEqual(["a", "b", "other"]);
    expect(inboxPhotos(photos, "u2").map((p) => p.id)).toEqual(["other"]);
  });

  it("lists sorted uploads that still have grouped items, oldest first", () => {
    const uploads = [
      upload("late", { createdAt: "2026-09-26T11:00:00.000Z" }),
      upload("early", { createdAt: "2026-09-26T08:00:00.000Z" }),
      upload("sorting", { state: "sorting" }),
      upload("done"),
    ];
    const items = [
      item("1", "grouped", { uploadId: "late" }),
      item("2", "grouped", { uploadId: "early" }),
      item("3", "grouped", { uploadId: "sorting" }),
      item("4", "ready", { uploadId: "done" }),
    ];
    expect(uploadsNeedingReview(uploads, items).map((u) => u.id)).toEqual(["early", "late"]);
  });

  it("spots a post that waits for an eBay connection", () => {
    expect(needsEbayConnection(item("a", "posting", { postError: "Connect eBay to post" }))).toBe(true);
    expect(needsEbayConnection(item("a", "post_error", { postError: "eBay is not connected." }))).toBe(true);
    expect(needsEbayConnection(item("a", "post_error", { postError: "Title too long" }))).toBe(false);
  });
});
