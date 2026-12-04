import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ebay/taxonomy", () => ({ appToken: vi.fn(async () => "app-token") }));
vi.mock("@/lib/ebay/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ebay/config")>()),
  isEbayAppConfigured: vi.fn(() => true),
}));
const create = vi.fn();
vi.mock("@/lib/openai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openai")>()),
  getClient: vi.fn(() => ({ responses: { create } })),
}));

import { appToken } from "@/lib/ebay/taxonomy";
import {
  buildRewriteInput,
  htmlToText,
  referenceListings,
  rewriteListing,
} from "@/lib/services/rewrite";
import type { CompsSummary, ListingResult } from "@/lib/types";

const listing: ListingResult = {
  title: "Canon AE-1 Film Camera",
  description: "Canon AE-1 35mm film camera body. Light wear on the top plate.",
  brand: "Canon",
  item_type: "Film Camera",
  condition: "GOOD",
  condition_notes: "Shutter not tested; seller to verify",
  item_specifics: { Model: "AE-1" },
};

const source = (n: number) => ({
  id: `v1|${n}|0`,
  title: `Canon AE-1 35mm SLR Film Camera Body ${n}`,
  url: `https://www.ebay.com/itm/${n}`,
  price: 100 + n,
  condition: "3000",
});

const comps = (count: number): CompsSummary => ({
  ok: true,
  query: "canon ae-1",
  count,
  confidence: 0.5,
  basis: "",
  sources: Array.from({ length: count }, (_, i) => source(i + 1)),
});

const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockImplementation(async (url: string) =>
    Response.json({
      description: `<div><style>.x{}</style><p>Great camera &amp; lens ${decodeURIComponent(url).split("|")[1]}</p></div>`,
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("htmlToText", () => {
  it("keeps readable text from seller HTML", () => {
    expect(
      htmlToText(
        "<style>p{color:red}</style><script>x()</script><p>Tested &amp; working&nbsp;&#8212; <b>mint</b></p><!-- c -->",
      ),
    ).toBe("Tested & working — mint");
  });

  it("clips long text at a word", () => {
    const text = htmlToText("word ".repeat(100), 42);
    expect(text.length).toBeLessThanOrEqual(43);
    expect(text.endsWith("word…")).toBe(true);
  });
});

describe("referenceListings", () => {
  it("fetches descriptions for the best three matches and keeps titles for the rest", async () => {
    const refs = await referenceListings(comps(12));
    expect(refs).toHaveLength(10);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(String(fetchMock.mock.calls[0][0])).toBe(
      "https://api.ebay.com/buy/browse/v1/item/v1%7C1%7C0",
    );
    expect(refs[0].description).toBe("Great camera & lens 1");
    expect(refs[3].description).toBeUndefined();
  });

  it("falls back to titles when descriptions can't be fetched", async () => {
    fetchMock.mockResolvedValue(new Response("nope", { status: 500 }));
    const refs = await referenceListings(comps(2));
    expect(refs.map((r) => r.description)).toEqual([undefined, undefined]);
    vi.mocked(appToken).mockRejectedValueOnce(new Error("no creds"));
    expect(await referenceListings(comps(1))).toEqual([
      { title: source(1).title, price: source(1).price },
    ]);
  });
});

describe("buildRewriteInput", () => {
  it("gives the model our facts and the references, but not the seller-review notes", () => {
    const input = buildRewriteInput(listing, [
      { title: "Ref A", price: 99, description: "Tested, with 50mm lens" },
      { title: "Ref B", price: 120 },
    ]);
    expect(input).toContain('"title": "Canon AE-1 Film Camera"');
    expect(input).toContain("[1] Ref A ($99.00)\nDescription: Tested, with 50mm lens");
    expect(input).toContain("[2] Ref B ($120.00)");
    expect(input).not.toContain("Shutter not tested");
  });

  it("adds the seller's instructions and locked values when there are any", () => {
    const refs = [{ title: "Ref A", price: 99 }];
    expect(buildRewriteInput(listing, refs)).not.toContain("SELLER INSTRUCTIONS");
    const input = buildRewriteInput(listing, refs, {
      instructions: "Mention the original strap.",
      lockedFacts: "- Title: Canon AE-1 Film Camera",
    });
    expect(input).toMatch(
      /^SELLER INSTRUCTIONS:\nMention the original strap\.\n\nLOCKED VALUES:\n- Title: Canon AE-1 Film Camera\n\nOUR LISTING:/,
    );
  });
});

describe("rewriteListing", () => {
  const answer = (body: object) =>
    create.mockResolvedValueOnce({
      model: "gpt-6-sol",
      status: "completed",
      output_text: JSON.stringify(body),
      usage: { input_tokens: 10, output_tokens: 5 },
    });

  it("returns the cleaned rewrite and the reference count", async () => {
    answer({
      title: "AE-1 35mm SLR Film Camera Body",
      description: "Preliminary cosmetic grade with light wear on the top plate. Seller to verify.",
    });
    const r = await rewriteListing(listing, comps(2), "gpt-6-sol");
    // optimizeTitle appends the missing brand.
    expect(r.title).toBe("AE-1 35mm SLR Film Camera Body Canon");
    expect(r.description).toBe("Light wear on the top plate.");
    expect(r.references).toBe(2);
    expect(r.usage).toHaveLength(1);
    const params = create.mock.calls[0][0];
    expect(params.model).toBe("gpt-6-sol");
    expect(params.input[0].content).toContain("Great camera & lens 1");
  });

  it("uses the default model when the setting isn't allowed", async () => {
    answer({ title: "Canon AE-1", description: "Body only." });
    await rewriteListing(listing, comps(1), "not-a-model");
    expect(create.mock.calls[0][0].model).toBe("gpt-6-sol");
  });

  it("refuses an empty answer", async () => {
    answer({ title: "", description: "x" });
    await expect(rewriteListing(listing, comps(1))).rejects.toThrow(/empty/);
  });
});
