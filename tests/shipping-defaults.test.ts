import { describe, expect, it } from "vitest";
import { applyShippingDefaults, defaultProblems, onDefaultPolicies, dropLabelPackage, packageFromLabel, prefillPackage, shippingDefaultNames } from "@/lib/shipping-defaults";
import { shippingSchema } from "@/lib/validation";
const defaults = shippingDefaultNames({
  EBAY_DEFAULT_FULFILLMENT_POLICY: "Ground Advantage ($5.00), 1 day handling",
  EBAY_DEFAULT_PAYMENT_POLICY: "Managed Payments",
  EBAY_DEFAULT_RETURN_POLICY: "Returns Accepted,Seller,30 Days,Money Back#1",
  EBAY_DEFAULT_LOCATION: "home - garage",
});
const options = {
  fulfillment: [
    { id: "usual", name: "Ground Advantage ($5.00), 1 day handling" },
    { id: "heavy", name: "Heavy shipping" },
  ],
  payment: [{ id: "payment", name: "Managed Payments" }],
  returns: [
    { id: "return", name: "Returns Accepted,Seller,30 Days,Money Back#1" },
  ],
  locations: [
    { id: "other", name: "Example Shop LLC · 10001 · US" },
    { id: "origin", name: "Home - Garage · 10002 · US" },
  ],
  defaults,
};
it("uses verified account IDs for the configured defaults, without overwriting overrides", () => {
  const filled = applyShippingDefaults({}, options);
  expect(filled).toEqual({
    fulfillmentPolicyId: "usual",
    paymentPolicyId: "payment",
    returnPolicyId: "return",
    locationKey: "origin",
  });
  expect(
    applyShippingDefaults({ fulfillmentPolicyId: "heavy" }, options)
      .fulfillmentPolicyId,
  ).toBe("heavy");
  expect(applyShippingDefaults({ locationKey: "other" }, options).locationKey)
    .toBe("other");
  expect(
    applyShippingDefaults({}, { ...options, fulfillment: [] }),
  ).not.toHaveProperty("fulfillmentPolicyId");
});
it("fills nothing without configured defaults, and skips blank ones", () => {
  expect(applyShippingDefaults({}, { ...options, defaults: undefined })).toEqual({});
  const some = shippingDefaultNames({ EBAY_DEFAULT_PAYMENT_POLICY: " Managed Payments ", EBAY_DEFAULT_LOCATION: "  " });
  expect(some).toEqual({ paymentPolicyId: "Managed Payments" });
  expect(applyShippingDefaults({}, options, some)).toEqual({ paymentPolicyId: "payment" });
});
it("allows absent measurements and rejects partial or invalid provided measurements", () => {
  const filled = applyShippingDefaults({}, options);
  expect(shippingSchema.safeParse(filled).success).toBe(true);
  expect(shippingSchema.safeParse({ ...filled, weightOz: 0 }).success).toBe(
    false,
  );
  expect(shippingSchema.safeParse({ ...filled, lengthIn: 10 }).success).toBe(
    false,
  );
  expect(shippingSchema.safeParse({ ...filled, weightOz: 8 }).success).toBe(
    true,
  );
});

describe("package label", () => {
  it("converts a printed weight and size to oz and inches, rounding up", () => {
    expect(
      packageFromLabel(
        { weight: 1.2, weight_unit: "kg", length: 30, width: 20, height: 10, dimension_unit: "cm", quote: "1.2 kg · 30 x 20 x 10 cm", photoIndices: [2] },
        3,
      ),
    ).toEqual({ weightOz: 42.4, lengthIn: 11.9, widthIn: 7.9, heightIn: 4, quote: "1.2 kg · 30 x 20 x 10 cm", photoIndices: [2] });
  });

  it("drops guesses, partial sizes and nothing-printed answers", () => {
    expect(packageFromLabel({ weight: 12, weight_unit: "oz", quote: "", photoIndices: [1] }, 2)).toBeUndefined();
    expect(packageFromLabel({ weight: 12, weight_unit: "oz", quote: "12 oz", photoIndices: [5] }, 2)).toBeUndefined();
    expect(
      packageFromLabel({ weight: 0, weight_unit: "", length: 10, width: 5, height: 0, dimension_unit: "in", quote: "10 x 5", photoIndices: [1] }, 2),
    ).toBeUndefined();
    expect(packageFromLabel({ weight: 2, weight_unit: "lb", length: 10, width: 5, height: 0, dimension_unit: "in", quote: "2 lb", photoIndices: [1] }, 2))
      .toEqual({ weightOz: 32, quote: "2 lb", photoIndices: [1] });
  });

  it("fills only empty package fields, and dimensions only as a set", () => {
    const label = { weightOz: 32, lengthIn: 12, widthIn: 8, heightIn: 4, quote: "2 lb", photoIndices: [1] };
    expect(prefillPackage({ locationKey: "home" }, label)).toEqual({
      locationKey: "home", weightOz: 32, lengthIn: 12, widthIn: 8, heightIn: 4,
    });
    expect(prefillPackage({ weightOz: 40, lengthIn: 14 }, label)).toEqual({ weightOz: 40, lengthIn: 14 });
    expect(prefillPackage({ weightOz: 40 }, undefined)).toEqual({ weightOz: 40 });
  });

  it("drops values the label filled in and keeps the owner's changes", () => {
    const label = { weightOz: 32, lengthIn: 12, widthIn: 8, heightIn: 4, quote: "2 lb", photoIndices: [1] };
    expect(dropLabelPackage({ locationKey: "home", weightOz: 32, lengthIn: 12, widthIn: 8, heightIn: 4 }, label))
      .toEqual({ locationKey: "home" });
    expect(dropLabelPackage({ weightOz: 36, lengthIn: 12, widthIn: 8, heightIn: 5 }, label))
      .toEqual({ weightOz: 36, lengthIn: 12, widthIn: 8, heightIn: 5 });
    expect(dropLabelPackage({ weightOz: 32 }, undefined)).toEqual({ weightOz: 32 });
  });
});
it("matches a default by eBay ID or by a unique name containing it, and reports the rest", () => {
  const near = {
    ...options,
    payment: [{ id: "pay-1", name: "eBay Managed Payments" }],
    returns: [{ id: "ret-1", name: "Returns Accepted, Seller, 30 Days, Money Back" }],
    locations: [{ id: "home-garage", name: "Warehouse · 10003 · US" }],
  };
  expect(applyShippingDefaults({}, near, { ...defaults, locationKey: "home-garage" })).toEqual({
    fulfillmentPolicyId: "usual",
    paymentPolicyId: "pay-1",
    returnPolicyId: "ret-1",
    locationKey: "home-garage",
  });
  expect(defaultProblems(near, { ...defaults, locationKey: "home-garage" })).toEqual([]);
  const twoReturns = {
    ...options,
    returns: [
      { id: "a", name: "Returns Accepted,Seller,30 Days,Money Back#1 old" },
      { id: "b", name: "Returns Accepted,Seller,30 Days,Money Back#1 new" },
    ],
    fulfillment: [{ id: "x", name: "Freight" }],
  };
  expect(applyShippingDefaults({}, twoReturns)).not.toHaveProperty("returnPolicyId");
  expect(defaultProblems(twoReturns).map((p) => [p.key, p.problem, p.available])).toEqual([
    ["fulfillmentPolicyId", "none", ["Freight"]],
    ["returnPolicyId", "several", ["Returns Accepted,Seller,30 Days,Money Back#1 old", "Returns Accepted,Seller,30 Days,Money Back#1 new"]],
  ]);
});
describe("heavy shipping default", () => {
  const names = shippingDefaultNames({
    EBAY_DEFAULT_FULFILLMENT_POLICY: "Ground Advantage ($5.00), 1 day handling",
    EBAY_DEFAULT_FULFILLMENT_POLICY_HEAVY: "Heavy shipping",
    EBAY_DEFAULT_PAYMENT_POLICY: "Managed Payments",
  });
  const lb = (n: number) => n * 16;
  it("reads the heavy policy and threshold, defaulting to 45 lb", () => {
    expect(names).toMatchObject({ fulfillmentPolicyHeavy: "Heavy shipping", heavyWeightLb: 45 });
    expect(
      shippingDefaultNames({ EBAY_DEFAULT_FULFILLMENT_POLICY_HEAVY: "Heavy shipping", EBAY_HEAVY_WEIGHT_LB: "30" }).heavyWeightLb,
    ).toBe(30);
    expect(shippingDefaultNames({ EBAY_HEAVY_WEIGHT_LB: "30" })).not.toHaveProperty("heavyWeightLb");
  });
  it("picks the heavy policy only over the threshold", () => {
    expect(applyShippingDefaults({}, options, names).fulfillmentPolicyId).toBe("usual");
    expect(applyShippingDefaults({ weightOz: lb(45) }, options, names).fulfillmentPolicyId).toBe("usual");
    expect(applyShippingDefaults({ weightOz: lb(45) + 1 }, options, names).fulfillmentPolicyId).toBe("heavy");
  });
  it("follows weight changes while the policy is still a default, never over the owner's pick", () => {
    const heavy = applyShippingDefaults({ fulfillmentPolicyId: "usual", weightOz: lb(50) }, options, names);
    expect(heavy.fulfillmentPolicyId).toBe("heavy");
    expect(applyShippingDefaults({ ...heavy, weightOz: lb(10) }, options, names).fulfillmentPolicyId).toBe("usual");
    const own = { ...options, fulfillment: [...options.fulfillment, { id: "mine", name: "Local pickup" }] };
    expect(applyShippingDefaults({ fulfillmentPolicyId: "mine", weightOz: lb(50) }, own, names).fulfillmentPolicyId).toBe("mine");
  });
  it("uses the usual policy when the heavy one matches nothing, and reports it", () => {
    const missing = { ...names, fulfillmentPolicyHeavy: "Freight" };
    expect(applyShippingDefaults({ weightOz: lb(60) }, options, missing).fulfillmentPolicyId).toBe("usual");
    expect(defaultProblems(options, missing).map((p) => [p.key, p.label, p.problem])).toEqual([
      ["fulfillmentPolicyHeavy", "Heavy shipping policy", "none"],
    ]);
  });
});

it("knows when a listing is on the default policies", () => {
  const filled = applyShippingDefaults({}, options);
  expect(onDefaultPolicies(filled, options)).toBe(true);
  expect(onDefaultPolicies({ ...filled, fulfillmentPolicyId: "heavy" }, options)).toBe(false);
  expect(onDefaultPolicies({ ...filled, locationKey: "" }, options)).toBe(false);
  expect(onDefaultPolicies(filled, { ...options, defaults: undefined })).toBe(false);
  expect(onDefaultPolicies(undefined, options)).toBe(false);
});
