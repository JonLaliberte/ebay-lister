import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import { mapToPoshmark, POSHMARK_MAX_PHOTOS } from "@/lib/cross-list/poshmark";
import { mapToDepop, DEPOP_MAX_PHOTOS } from "@/lib/cross-list/depop";
import { photoZip } from "@/lib/cross-list/shared";
import type { ListingResult } from "@/lib/types";

const base: ListingResult = {
  title: "Madewell Linen Button Front Shirt Womens Size M Blue",
  description: "Light blue linen shirt.",
  category: "womens_top",
  brand: "Madewell",
  size: "M",
  color: ["Blue", "White"],
  condition: "EXCELLENT",
  suggested_price: "24.5",
};

describe("mapToPoshmark", () => {
  it("maps category, condition, price and first color", () => {
    expect(mapToPoshmark(base)).toEqual({
      title: base.title,
      description: base.description,
      category: "Women",
      subcategory: "Tops",
      brand: "Madewell",
      size: "M",
      condition: "Excellent",
      price: 24.5,
      color: "Blue",
    });
  });

  it("moves accessories to Men when the Department says so", () => {
    const m = mapToPoshmark({
      ...base,
      category: "wallet",
      item_specifics: { Department: "Men" },
    });
    expect([m.category, m.subcategory]).toEqual(["Men", "Bags"]);
    const j = mapToPoshmark({
      ...base,
      category: "jewelry",
      item_specifics: { Department: "Men" },
    });
    expect([j.category, j.subcategory]).toEqual(["Men", "Accessories"]);
    expect(mapToPoshmark({ ...base, category: "wallet" }).category).toBe(
      "Women",
    );
  });

  it("falls back to Other for unknown or non-apparel categories", () => {
    const m = mapToPoshmark({ ...base, category: "knife" });
    expect([m.category, m.subcategory]).toEqual(["Other", "Miscellaneous"]);
    expect(mapToPoshmark({ ...base, category: undefined }).category).toBe(
      "Other",
    );
  });

  it("enforces the $3 minimum but never invents a missing price", () => {
    expect(mapToPoshmark({ ...base, suggested_price: 1.25 }).price).toBe(3);
    expect(mapToPoshmark({ ...base, suggested_price: "" }).price).toBe(
      undefined,
    );
    expect(mapToPoshmark({ ...base, suggested_price: 0 }).price).toBe(
      undefined,
    );
  });

  it("trims the title, defaults brand and maps every eBay condition", () => {
    const m = mapToPoshmark({ ...base, title: "x".repeat(90), brand: " " });
    expect(m.title).toHaveLength(80);
    expect(m.brand).toBe("Unbranded");
    const cond = (condition: string) =>
      mapToPoshmark({ ...base, condition }).condition;
    expect(cond("NEW_WITH_TAGS")).toBe("NWT");
    expect(cond("NEW_NO_TAGS")).toBe("NWOT");
    expect(cond("very good")).toBe("Good");
    expect(cond("FAIR")).toBe("Fair");
    expect(cond("FOR_PARTS_OR_NOT_WORKING")).toBe("Fair");
  });
});

describe("mapToDepop", () => {
  it("maps category, condition and price without a minimum", () => {
    const m = mapToDepop({ ...base, suggested_price: 2 });
    expect(m).toMatchObject({
      category: "Tops",
      condition: "Like new",
      price: 2,
      color: "Blue",
    });
    expect(mapToDepop({ ...base, category: "vinyl_record" }).category).toBe(
      "Music",
    );
    expect(mapToDepop({ ...base, category: "made_up" }).category).toBe("Other");
    expect(mapToDepop({ ...base, condition: "FAIR" }).condition).toBe("Worn");
  });

  it("reads color from a pipe-separated string or item specifics", () => {
    expect(mapToDepop({ ...base, color: "Black | Red" }).color).toBe("Black");
    expect(
      mapToDepop({
        ...base,
        color: undefined,
        item_specifics: { Color: "Green" },
      }).color,
    ).toBe("Green");
  });
});

describe("photoZip", () => {
  it("keeps only the platform's photo limit, in listing order", async () => {
    const jpeg = btoa("jpeg-bytes");
    const images = Array.from({ length: 6 }, () => ({
      mediaType: "image/jpeg",
      data: jpeg,
    }));
    const zip = await JSZip.loadAsync(
      await (await photoZip(images, DEPOP_MAX_PHOTOS)).arrayBuffer(),
    );
    expect(Object.keys(zip.files)).toEqual([
      "photo_01.jpg",
      "photo_02.jpg",
      "photo_03.jpg",
      "photo_04.jpg",
    ]);
    expect(await zip.file("photo_01.jpg")!.async("string")).toBe("jpeg-bytes");
    expect(POSHMARK_MAX_PHOTOS).toBe(16);
  });
});
