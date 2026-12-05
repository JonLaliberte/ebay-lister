// Display formatting shared by the listing screens and the usage card.

export function formatUsd(n: number): string {
  if (n > 0 && n < 0.01) return "<$0.01";
  return `$${n.toFixed(2)}`;
}

// 1.5K, 18.5K, 250K, 1.28M: trailing zeros dropped.
export function formatTokens(n: number): string {
  const trim = (s: string) => s.replace(/\.?0+$/, "");
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${trim((n / 1000).toFixed(1))}K`;
  return `${trim((n / 1_000_000).toFixed(2))}M`;
}

export function formatPrice(n: number | null): string {
  return n === null ? "—" : `$${n.toFixed(2)}`;
}

// eBay's pre-owned condition tiers, matching the values the model returns.
export const CONDITIONS: { value: string; label: string }[] = [
  { value: "NEW_WITH_TAGS", label: "New with tags" },
  { value: "NEW_NO_TAGS", label: "New without tags" },
  { value: "NEW_WITH_DEFECTS", label: "New with defects" },
  { value: "EXCELLENT", label: "Pre-owned · Excellent" },
  { value: "VERY_GOOD", label: "Pre-owned · Very good" },
  { value: "GOOD", label: "Pre-owned · Good" },
  { value: "FAIR", label: "Pre-owned · Fair" },
  { value: "FOR_PARTS_OR_NOT_WORKING", label: "For parts / not working" },
];

export function conditionLabel(value?: string): string {
  if (!value) return "—";
  return CONDITIONS.find((c) => c.value === value)?.label ?? value.replace(/_/g, " ");
}
