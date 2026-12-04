import { expect, it, vi } from "vitest";

const facts = [
  { name: "Upper Material", value: "Leather", basis: "estimate", quote: "", photoIndices: [1], confidence: 75 },
  { name: "Shoe Width", value: "Wide", basis: "estimate", quote: "", photoIndices: [1], confidence: 40 },
  { name: "US Shoe Size", value: "6.5", basis: "label", quote: "US 6.5", photoIndices: [1], confidence: 99 },
];
vi.mock("@/lib/openai", () => ({
  getClient: () => ({}),
  jsonFormat: () => ({}),
  reasoningParams: () => ({}),
  parseModelJson: (t: string) => JSON.parse(t),
}));
vi.mock("@/lib/ai-usage", () => ({
  measuredMessage: async () => ({ output_text: JSON.stringify({ facts }) }),
  outputText: (r: { output_text: string }) => r.output_text,
}));

it("fills confident estimates, marks them, and leaves low-confidence aspects blank", async () => {
  const { fillRecommendedAspects } = await import("@/lib/ebay/aspectFill");
  const listing = { title: "adidas Superstar", description: "" } as any;
  const aspects: Record<string, string[]> = {};
  const meta = ["Upper Material", "Shoe Width", "US Shoe Size"].map((name) => ({
    name,
    required: false,
    usage: "RECOMMENDED",
    mode: "FREE_TEXT",
    cardinality: "SINGLE",
    values: [],
  })) as any;
  await fillRecommendedAspects(listing, aspects, meta, "t", [
    { data: "aGVsbG8=", mediaType: "image/jpeg" } as any,
  ]);
  expect(aspects["Upper Material"]).toEqual(["Leather"]);
  expect(aspects["US Shoe Size"]).toEqual(["6.5"]);
  expect(aspects["Shoe Width"]).toBeUndefined();
  expect(listing.estimates).toEqual({ "Upper Material": 75 });
});

it("asks for a best guess on always-estimate aspects in the fill prompt", async () => {
  const { alwaysEstimatePromptLine } = await import("@/lib/ebay/aspectFill");
  expect(alwaysEstimatePromptLine(["Upper Material", "Color"])).toContain('"Upper Material"');
  expect(alwaysEstimatePromptLine(["Color"])).toBe("");
});

it("keeps old facts tied to their photos when a new preparation uses a different selection", async () => {
  const { fillRecommendedAspects } = await import("@/lib/ebay/aspectFill");
  const listing = { title: "Shoe", description: "", evidence: { Brand: [1] }, evidencePhotoIds: { Brand: ["old-photo"] } } as any;
  const aspects = { Brand: ["adidas"] };
  await fillRecommendedAspects(listing, aspects, [{
    name: "Upper Material", required: false, usage: "RECOMMENDED", mode: "FREE_TEXT", cardinality: "SINGLE", values: [],
  }], "sku", [{ data: "AAAA", mediaType: "image/jpeg", photoId: "new-photo" }]);
  expect(listing.evidencePhotoIds).toEqual({ Brand: ["old-photo"], "Upper Material": ["new-photo"] });
});
