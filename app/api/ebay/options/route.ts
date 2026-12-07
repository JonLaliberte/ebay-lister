import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { getAccessToken } from "@/lib/ebay/session";
import { fetchAccountOptions } from "@/lib/ebay/publish";
import { withDeadline } from "@/lib/network";
import { defaultProblems, shippingDefaultNames } from "@/lib/shipping-defaults";
export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  return withDeadline(25_000, async () => {
    try {
      const token = await getAccessToken();
      if (!token)
        return NextResponse.json(
          {
            ok: false,
            error: "Connect eBay to choose policies and shipping origin.",
          },
          { status: 401 },
        );
      const options = { ...(await fetchAccountOptions(token)), defaults: shippingDefaultNames() };
      for (const p of defaultProblems(options))
        console.warn(
          `[ebay options] Default ${p.label.toLowerCase()} "${p.name}" ${p.problem === "none" ? "matches nothing" : "matches several options"} on the eBay account, so it is not filled in. Account has: ${p.available.map((n) => `"${n}"`).join(", ") || "none"}.`,
        );
      return NextResponse.json({ ok: true, options });
    } catch (e) {
      return NextResponse.json(
        { ok: false, error: (e as Error).message },
        { status: 502 },
      );
    }
  });
}
