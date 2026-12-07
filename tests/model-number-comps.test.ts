import { expect, it } from "vitest";
import { buildCompQuery, modelNumbers, titleMatches } from "@/lib/ebay/comps";
import type { ListingResult } from "@/lib/types";

// Trimmed from three production drafts whose price checks all came back
// "unavailable": the model number was left out of the search and the title
// filter demanded loose words such as "Plastic" instead.
const monitor: ListingResult = {
  title: 'Dell UltraSharp U2723QE 27" 4K USB-C Hub Monitor Black',
  description: "",
  brand: "Dell",
  item_type: "USB-C hub monitor",
  size: '27"',
  category: "electronics",
  item_specifics: { Model: "U2723QE" },
  search_terms: ["U2723QE", "UltraSharp", "USB-C Hub Monitor", "DisplayHDR 400"],
};
const babyCam: ListingResult = {
  title: "Infant Optics DXR-8 Baby Monitor Camera with Power Adapter White",
  description: "",
  brand: "Infant Optics",
  item_type: "Baby monitor camera",
  material: "Plastic",
  item_specifics: { Model: "DXR-8" },
  search_terms: ["INFANT OPTICS"],
};
const acController: ListingResult = {
  title: "Intesis FJ-IR-WIFI-1NA Infrared Wi-Fi AC Controller White",
  description: "",
  brand: "Intesis",
  item_type: "Infrared Wi-Fi air conditioner controller",
  material: "Plastic",
  item_specifics: { MPN: "FJ-IR-WIFI-1NA" },
  search_terms: ["FJ-IR-WIFI-1NA", "IS-IR-WIFI-1", "Intesis Home"],
};

it("searches by brand and model number when the item has one", () => {
  expect(buildCompQuery(monitor)).toBe("Dell U2723QE");
  expect(buildCompQuery(babyCam)).toBe("Infant Optics DXR-8");
  expect(buildCompQuery(acController)).toBe("Intesis FJ-IR-WIFI-1NA");
});

it("accepts comp titles that carry the model number, however it is punctuated", () => {
  for (const l of [monitor, babyCam, acController])
    expect(titleMatches(l, l.title, false)).toBe(true);
  expect(
    titleMatches(monitor, "Dell U2723QE 27in 4K UHD IPS Monitor w/ Stand", false),
  ).toBe(true);
  expect(
    titleMatches(babyCam, "Infant Optics DXR8 Video Baby Monitor Camera Only", false),
  ).toBe(true);
  expect(
    titleMatches(acController, "Intesis FJ IR WIFI 1NA Fujitsu Wifi Controller", false),
  ).toBe(true);
});

it("rejects comp titles with a different model number", () => {
  expect(titleMatches(monitor, "Dell UltraSharp U2724D 27in QHD Monitor", false)).toBe(false);
  expect(titleMatches(monitor, "Dell UltraSharp U2723QEX Monitor", false)).toBe(false);
  expect(titleMatches(babyCam, "Infant Optics DXR-5 Baby Monitor", false)).toBe(false);
});

it("keeps apparel on its own matching rules", () => {
  const pants: ListingResult = {
    title: "Chubbies Originals Pant",
    description: "",
    brand: "Chubbies",
    item_type: "Chino Pants",
    category: "mens_pants",
    item_specifics: { MPN: "777243-026" },
  };
  expect(buildCompQuery(pants)).not.toContain("777243-026");
});

it("rejects accessories that name the model", () => {
  expect(titleMatches(monitor, "Monitor Stand for Dell U2723QE", false)).toBe(false);
  expect(titleMatches(monitor, "Replacement Power Cable fits Dell U2723QE", false)).toBe(false);
  expect(titleMatches(babyCam, "Wall Mount Compatible with Infant Optics DXR-8", false)).toBe(false);
  // Accessory words the listing itself uses are fine.
  expect(
    titleMatches(babyCam, "Infant Optics DXR-8 Camera Unit with Power Adapter", false),
  ).toBe(true);
});

it("accepts either a Model or an MPN, and ignores ISBN, UPC and EAN", () => {
  const both: ListingResult = {
    ...monitor,
    item_specifics: { Model: "U2723QE", MPN: "DELL-U2723QE" },
  };
  expect(buildCompQuery(both)).toBe("Dell U2723QE");
  expect(titleMatches(both, "Dell UltraSharp U2723QE 27in Monitor", false)).toBe(true);
  const book: ListingResult = {
    title: "The Hobbit hardcover",
    description: "",
    brand: "Houghton Mifflin",
    item_type: "Hardcover book",
    item_specifics: { ISBN: "0-618-00221-9" },
  };
  expect(modelNumbers(book)).toEqual([]);
});
