import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ListingResult } from "@/lib/types";

const suggest = vi.fn();
const create = vi.fn();
vi.mock("@/lib/ebay/taxonomy", () => ({
  suggestLeafCategories: (q: string, n: number) => suggest(q, n),
}));
vi.mock("@/lib/openai", async (orig) => ({
  ...(await orig<typeof import("@/lib/openai")>()),
  getClient: () => ({ responses: { create } }),
}));

import { pickLeafCategory } from "@/lib/ebay/category-pick";

const cat = (id: string, path: string) => ({ id, name: path, path });
const listing: ListingResult = {
  title: "Dyson V8 Crevice Tool Attachment",
  description: "A crevice tool for Dyson V8 cordless vacuums.",
  brand: "Dyson",
  item_type: "Crevice Tool",
  category_hint: "Vacuum Parts & Accessories",
} as ListingResult;

describe("pickLeafCategory", () => {
  beforeEach(() => {
    suggest.mockImplementation(async (q: string) =>
      q.startsWith("Vacuum")
        ? [cat("1", "Home > Vacuum Parts & Accessories")]
        : [cat("2", "Home > Vacuum Cleaners"), cat("1", "Home > Vacuum Parts & Accessories")],
    );
  });
  afterEach(() => vi.clearAllMocks());

  it("asks one query per distinct phrase and pools the categories", async () => {
    create.mockResolvedValue({ output_text: '{"choice": 2}', usage: {} });
    const out = await pickLeafCategory(listing);
    expect(suggest.mock.calls.map((c) => c[0])).toEqual([
      "Vacuum Parts & Accessories",
      "Dyson Crevice Tool",
      "Dyson V8 Crevice Tool Attachment",
    ]);
    expect(out.map((c) => c.id)).toEqual(["2", "1"]);
  });

  it("puts the model's choice first", async () => {
    create.mockResolvedValue({ output_text: '{"choice": 1}', usage: {} });
    suggest.mockResolvedValue([cat("2", "Vacuum Cleaners"), cat("1", "Vacuum Parts")]);
    expect((await pickLeafCategory(listing))[0].id).toBe("2");
    create.mockResolvedValue({ output_text: '{"choice": 2}', usage: {} });
    expect((await pickLeafCategory(listing))[0].id).toBe("1");
  });

  it("falls back to eBay's first suggestion when the model fails or answers out of range", async () => {
    suggest.mockResolvedValue([cat("2", "Vacuum Cleaners"), cat("1", "Vacuum Parts")]);
    create.mockRejectedValue(new Error("down"));
    expect((await pickLeafCategory(listing))[0].id).toBe("2");
    create.mockResolvedValue({ output_text: '{"choice": 9}', usage: {} });
    expect((await pickLeafCategory(listing))[0].id).toBe("2");
  });
});
