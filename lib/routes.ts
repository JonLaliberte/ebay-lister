const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

// "/" has no screen of its own. eBay's OAuth round trip comes back to
// "/?ebay=…" (the callback route, and the "declined" URL set in eBay's
// developer portal), and the Settings screen shows that result.
export function rootRedirectTarget(
  params: Record<string, string | string[] | undefined>,
): string {
  const ebay = first(params.ebay);
  if (!ebay) return "/listings";
  const q = new URLSearchParams({ ebay });
  const msg = first(params.msg);
  if (msg) q.set("msg", msg);
  return `/settings?${q}`;
}
