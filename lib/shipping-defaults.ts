import type { AccountOptions } from "./ebay/publish";
import type { PackageLabel } from "./types";
import type { ShippingSelection } from "./validation";
const keys = {
  fulfillmentPolicyId: "fulfillment",
  paymentPolicyId: "payment",
  returnPolicyId: "returns",
  locationKey: "locations",
} as const;

/**
 * The seller's usual policies and ship-from location, by their names on eBay.
 * Set on the server (EBAY_DEFAULT_* in .env) and sent with the account
 * options. A blank name means no default for that field.
 */
export type ShippingDefaultNames = Partial<Record<keyof typeof keys, string>>;

/** Server only: the default names from the environment. */
export function shippingDefaultNames(env: Record<string, string | undefined> = process.env): ShippingDefaultNames {
  const names: ShippingDefaultNames = {
    fulfillmentPolicyId: env.EBAY_DEFAULT_FULFILLMENT_POLICY?.trim(),
    paymentPolicyId: env.EBAY_DEFAULT_PAYMENT_POLICY?.trim(),
    returnPolicyId: env.EBAY_DEFAULT_RETURN_POLICY?.trim(),
    locationKey: env.EBAY_DEFAULT_LOCATION?.trim(),
  };
  for (const key of Object.keys(names) as (keyof ShippingDefaultNames)[])
    if (!names[key]) delete names[key];
  return names;
}

const normalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
// A location is named "name · zip · country"; only its name is compared.
const optionName = (key: keyof typeof keys, name: string) =>
  normalize(key === "locationKey" ? name.split("·")[0] : name);

/**
 * The account options that a configured default picks. In order, the first
 * rule with any hit wins: same name (case and punctuation ignored), same eBay
 * ID, then one name containing the other (e.g. "Money Back" for
 * "Money Back#1"). A field is filled only when its rule finds exactly one.
 */
function defaultMatches(
  key: keyof typeof keys,
  name: string,
  options: AccountOptions,
): { id: string; name: string }[] {
  const list = options[keys[key]];
  const want = normalize(name);
  if (!want) return [];
  const same = list.filter((o) => optionName(key, o.name) === want);
  if (same.length) return same;
  const byId = list.filter((o) => o.id === name);
  if (byId.length) return byId;
  return list.filter((o) => {
    const have = optionName(key, o.name);
    const [short, long] = have.length < want.length ? [have, want] : [want, have];
    return short.length >= 6 && long.includes(short);
  });
}

/**
 * Fills empty policy and location fields with the account's option that the
 * configured default names (see defaultMatches). The owner's own choices are
 * never replaced.
 */
export function applyShippingDefaults(
  current: Partial<ShippingSelection>,
  options: AccountOptions,
  names: ShippingDefaultNames = options.defaults ?? {},
): Partial<ShippingSelection> {
  const next = { ...current };
  for (const key of Object.keys(keys) as (keyof typeof keys)[]) {
    const name = names[key];
    if (next[key] || !name) continue;
    const matches = defaultMatches(key, name, options);
    if (matches.length === 1) next[key] = matches[0].id;
  }
  return next;
}

export const DEFAULT_LABELS: Record<keyof typeof keys, string> = {
  fulfillmentPolicyId: "Shipping policy",
  paymentPolicyId: "Payment policy",
  returnPolicyId: "Return policy",
  locationKey: "Ship-from location",
};

export interface DefaultProblem {
  key: keyof typeof keys;
  label: string;
  /** The configured name. */
  name: string;
  /** "none": nothing on the account matches; "several": more than one does. */
  problem: "none" | "several";
  /** The names on the account to choose from. */
  available: string[];
}

/** Configured defaults that fill nothing, because no option or several match. */
export function defaultProblems(
  options: AccountOptions,
  names: ShippingDefaultNames = options.defaults ?? {},
): DefaultProblem[] {
  const out: DefaultProblem[] = [];
  for (const key of Object.keys(keys) as (keyof typeof keys)[]) {
    const name = names[key];
    if (!name) continue;
    const n = defaultMatches(key, name, options).length;
    if (n === 1) continue;
    out.push({
      key,
      label: DEFAULT_LABELS[key],
      name,
      problem: n ? "several" : "none",
      available: options[keys[key]].map((o) => o.name),
    });
  }
  return out;
}

// What the writer returns for a printed weight/size (lib/ai-schema.ts).
export interface RawPackageLabel {
  weight?: number;
  weight_unit?: string;
  length?: number;
  width?: number;
  height?: number;
  dimension_unit?: string;
  quote?: string;
  photoIndices?: number[];
}

const OZ_PER: Record<string, number> = { oz: 1, lb: 16, g: 1 / 28.349523125, kg: 35.27396195 };
const IN_PER: Record<string, number> = { in: 1, cm: 1 / 2.54, mm: 1 / 25.4 };
// Round up to 0.1: a package declared a little heavy or large is safer than
// one declared light or small.
const up = (n: number) => Math.ceil(n * 10 - 1e-9) / 10;

/**
 * A printed weight/size converted to oz and inches, or undefined when the
 * photos show none. Only label text counts: without a quote and a photo it's
 * a guess, and guesses are dropped. Out-of-range values are dropped too.
 */
export function packageFromLabel(
  raw: RawPackageLabel | undefined,
  photoCount: number,
): PackageLabel | undefined {
  if (!raw?.quote?.trim()) return undefined;
  const photoIndices = (raw.photoIndices ?? []).filter(
    (i) => Number.isInteger(i) && i >= 1 && i <= photoCount,
  );
  if (!photoIndices.length) return undefined;
  const out: PackageLabel = { quote: raw.quote.trim().slice(0, 500), photoIndices };
  const ozPer = OZ_PER[raw.weight_unit ?? ""];
  if (ozPer && raw.weight && raw.weight > 0) {
    const oz = up(raw.weight * ozPer);
    if (oz <= 2400) out.weightOz = oz;
  }
  const inPer = IN_PER[raw.dimension_unit ?? ""];
  const dims = [raw.length, raw.width, raw.height].map((d) =>
    inPer && d && d > 0 ? up(d * inPer) : 0,
  );
  if (dims.every((d) => d > 0 && d <= 200))
    [out.lengthIn, out.widthIn, out.heightIn] = dims;
  return out.weightOz || out.lengthIn ? out : undefined;
}

/**
 * Fills empty package fields from a printed label. The owner's own values are
 * never replaced, and dimensions go in only as a full set of three.
 */
export function prefillPackage(
  shipping: Partial<ShippingSelection>,
  label: PackageLabel | undefined,
): Partial<ShippingSelection> {
  if (!label) return shipping;
  const next = { ...shipping };
  if (next.weightOz === undefined && label.weightOz) next.weightOz = label.weightOz;
  if (
    next.lengthIn === undefined &&
    next.widthIn === undefined &&
    next.heightIn === undefined &&
    label.lengthIn &&
    label.widthIn &&
    label.heightIn
  ) {
    next.lengthIn = label.lengthIn;
    next.widthIn = label.widthIn;
    next.heightIn = label.heightIn;
  }
  return next;
}

/**
 * Package fields that still hold what `label` filled in, removed. Called when
 * the listing that read the label goes away (rewrite, photo change), so a new
 * write can fill them from its own label, or leave them empty when it finds
 * none. Values the owner changed differ from the label and stay.
 */
export function dropLabelPackage(
  shipping: Partial<ShippingSelection>,
  label: PackageLabel | undefined,
): Partial<ShippingSelection> {
  if (!label) return shipping;
  const next = { ...shipping };
  if (label.weightOz !== undefined && next.weightOz === label.weightOz) delete next.weightOz;
  if (
    label.lengthIn !== undefined &&
    next.lengthIn === label.lengthIn &&
    next.widthIn === label.widthIn &&
    next.heightIn === label.heightIn
  ) {
    delete next.lengthIn;
    delete next.widthIn;
    delete next.heightIn;
  }
  return next;
}
