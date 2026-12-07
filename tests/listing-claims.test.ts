import { describe, expect, it } from "vitest";
import {
  cleanClaims,
  ensureUntestedNote,
  sellerMentionsTesting,
  unknownsToCheck,
} from "@/lib/listing-claims";
import { parseListing } from "@/lib/validation";
import type { ListingResult } from "@/lib/types";

const base = (over: Partial<ListingResult> = {}): ListingResult => ({
  title: "Dyson V8 Battery",
  description: "Battery for the Dyson V8.",
  condition: "EXCELLENT",
  ...over,
});

describe("cleanClaims", () => {
  it("keeps well-formed claims and clamps confidence", () => {
    expect(
      cleanClaims([
        { text: " Made by Dyson. ", source: "photo", confidence: 140 },
        { text: "Fits the V8.", source: "unknown", confidence: 65.4 },
        { text: "", source: "photo", confidence: 90 },
        { text: "Bad source", source: "guess", confidence: 50 },
        null,
      ]),
    ).toEqual([
      { text: "Made by Dyson.", source: "photo", confidence: 100 },
      { text: "Fits the V8.", source: "unknown", confidence: 65 },
    ]);
    expect(cleanClaims("nope")).toEqual([]);
  });

  it("passes listing validation", () => {
    const claims = cleanClaims([{ text: "Fits the V8.", source: "researched", confidence: 80 }]);
    expect(parseListing({ ...base(), claims }).claims).toEqual(claims);
  });
});

describe("unknownsToCheck", () => {
  it("lists only best guesses, with how sure", () => {
    const listing = base({
      claims: [
        { text: "Made by Dyson.", source: "photo", confidence: 95 },
        { text: "Fits the Dyson V8.", source: "unknown", confidence: 70 },
      ],
    });
    expect(unknownsToCheck(listing)).toEqual(["Fits the Dyson V8. (best guess, 70% sure)"]);
    expect(unknownsToCheck(base())).toEqual([]);
    expect(unknownsToCheck(undefined)).toEqual([]);
  });
});

describe("ensureUntestedNote", () => {
  it("says untested when the seller said nothing about testing", () => {
    const l = base();
    ensureUntestedNote(l, "");
    expect(l.condition_notes).toBe("Untested.");
  });

  it("puts untested before existing notes, once", () => {
    const l = base({ condition_notes: "Box is crushed." });
    ensureUntestedNote(l, "charger not included");
    expect(l.condition_notes).toBe("Untested. Box is crushed.");
    ensureUntestedNote(l, undefined);
    expect(l.condition_notes).toBe("Untested. Box is crushed.");
  });

  it("follows the seller when their notes mention testing", () => {
    for (const notes of ["Tested and works.", "not tested", "Untested, sold as is", "testing showed it powers on"]) {
      expect(sellerMentionsTesting(notes)).toBe(true);
      const l = base({ condition_notes: "" });
      ensureUntestedNote(l, notes);
      expect(l.condition_notes).toBe("");
    }
    expect(sellerMentionsTesting("latest model")).toBe(false);
  });

  it("counts a locked description that mentions testing", () => {
    const l = base();
    ensureUntestedNote(l, "\n- Description (locked): Tested and works.");
    expect(l.condition_notes).toBeUndefined();
  });

  it("leaves for-parts items alone", () => {
    const l = base({ condition: "FOR_PARTS_OR_NOT_WORKING", condition_notes: "Does not power on." });
    ensureUntestedNote(l, "");
    expect(l.condition_notes).toBe("Does not power on.");
  });
});
