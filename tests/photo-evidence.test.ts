import { expect, it } from "vitest";
import { capturePhotoEvidence, evidencePhotoNumbers } from "@/lib/photo-evidence";
import { fitImageBudget } from "@/lib/server/providers";
import { parseListing } from "@/lib/validation";

it("keeps generation-time evidence when selection changes and survives storage validation", () => {
  const listing = capturePhotoEvidence({ title: "Coat", description: "", evidence: { Material: [1] } }, [
    { photoId: "p1", data: "AAAA", mediaType: "image/jpeg" },
    { photoId: "p2", data: "AAAA", mediaType: "image/jpeg" },
  ]);
  const saved = parseListing(JSON.parse(JSON.stringify(listing)));
  // Whether photo 1 is selected now has no effect on provenance.
  expect(evidencePhotoNumbers(saved, "Material", ["p1", "p2"])).toEqual([1]);
  expect(evidencePhotoNumbers(saved, "Material", ["p2", "p1"])).toEqual([2]);
  expect(evidencePhotoNumbers(saved, "Material", ["p2"])).toEqual([]);
  expect(evidencePhotoNumbers({ ...saved, evidence: {} }, "Material", ["p1", "p2"])).toEqual([]);
});

it("captures IDs after the provider image budget skips an oversized image", () => {
  const images = fitImageBudget([
    { photoId: "skipped", data: "A".repeat(2_800_001), mediaType: "image/jpeg" },
    { photoId: "used", data: "AAAA", mediaType: "image/jpeg" },
  ]);
  expect(capturePhotoEvidence({ title: "Coat", description: "", evidence: { Brand: [1] } }, images)
    .evidencePhotoIds).toEqual({ Brand: ["used"] });
});

it("does not invent provenance for legacy drafts", () => {
  expect(evidencePhotoNumbers({ title: "Coat", description: "", evidence: { Brand: [1] } }, "Brand", ["p2"])).toEqual([]);
});
