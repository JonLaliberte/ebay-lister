import type { ListingResult } from "@/lib/types";
import { isApparel, apparelQuery } from "./apparel-comps";

export function isNewGrade(condition: string | undefined): boolean {
  return /^NEW/i.test(String(condition || ""));
}

export function comparisonTerms(listing: ListingResult): string[] {
  const specifics = listing.item_specifics ?? {};
  const critical = [
    specifics.Collaboration,
    listing.material || specifics.Material,
    specifics.Style,
  ].filter((v): v is string => Boolean(v?.trim()));
  const normalize = (v: string) =>
    v
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  const brand = normalize(listing.brand || "");
  const copyright = normalize(specifics.Copyright || "");
  const other = (listing.search_terms ?? [])
    .map((t) => {
      const n = normalize(t);
      return brand && n.startsWith(brand + " ")
        ? n
            .slice(brand.length)
            .trim()
            .replace(/^(for|x) /, "")
        : t;
    })
    .filter((t) => {
      const n = normalize(t);
      return (
        n &&
        n !== brand &&
        n !== brand + " brand" &&
        n !== "brand" &&
        !/^made in /i.test(t) &&
        (!copyright || n !== copyright) &&
        !compIdentifiers(listing).some((id) => normalize(id) === n) &&
        !critical.some((c) => normalize(c) === n)
      );
    });
  // Preserve all supplied identifying phrases: matching only a collaboration
  // or fiber can still admit a different garment style. Sparse results are honest.
  return [...new Set([...critical, ...other])].slice(0, 6);
}

// Model or part numbers (MPN/Model with a digit) of a non-apparel item. They
// name the exact product, so they lead the search and the title check;
// descriptive phrases such as "Plastic" or "DisplayHDR 400" would exclude
// most real comps. Garments keep their own style-based matching. Model comes
// first, since sellers put it in titles; the MPN is the fallback.
export function modelNumbers(listing: ListingResult): string[] {
  if (isApparel(listing)) return [];
  const ids = ["Model", "MPN"]
    .map((k) => String(listing.item_specifics?.[k] || "").trim())
    .filter(
      (id) =>
        !/^(unknown|n\/?a|does not apply)$/i.test(id) &&
        /\d/.test(id) &&
        id.replace(/[^a-z0-9]/gi, "").length >= 3,
    );
  return [...new Set(ids)];
}

export function buildCompQuery(listing: ListingResult): string {
  if (isApparel(listing)) return apparelQuery(listing);
  const brand = String(listing.brand || "").trim();
  const usableBrand =
    brand && !/^(no\s?brand|unbranded|unknown)$/i.test(brand) ? brand : "";
  const models = modelNumbers(listing);
  if (models.length)
    return [usableBrand, models[0]].filter(Boolean).join(" ").slice(0, 100);
  const itemType = String(listing.item_type || "").trim();
  const ids = compIdentifiers(listing).filter((id) => !/^\d{8,14}$/.test(id));
  const terms = comparisonTerms(listing);
  const parts = [
    usableBrand,
    ...(terms.length ? terms : ids),
    ...(!terms.length && listing.material ? [String(listing.material)] : []),
    itemType,
    String(listing.size || ""),
    String(listing.item_specifics?.Edition || ""),
  ].filter(Boolean);
  if (parts.length) return [...new Set(parts)].join(" ").slice(0, 100);
  // No brand/type — fall back to the first few title words.
  return String(listing.title || "")
    .split(/\s+/)
    .slice(0, 6)
    .join(" ")
    .slice(0, 100);
}

export function compIdentifiers(listing: ListingResult): string[] {
  const fields = ["UPC", "ISBN", "EAN", "MPN", "Model"];
  return [
    ...new Set(
      fields
        .map((k) => String(listing.item_specifics?.[k] || "").trim())
        .filter((v) => v && !/^(unknown|n\/?a|does not apply)$/i.test(v)),
    ),
  ];
}
