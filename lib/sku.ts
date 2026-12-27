export function isPersonalSku(sku: string) {
  return /^Personal-\d+$/.test(sku);
}

// "Personal-0001" … "Personal-9999", then "Personal-10000" onward (padding is a
// minimum width, never a cap).
export function formatSku(n: number): string {
  return `Personal-${String(n).padStart(4, "0")}`;
}
