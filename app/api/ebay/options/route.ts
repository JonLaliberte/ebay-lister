import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { getAccessToken } from "@/lib/ebay/session";
import { fetchAccountOptions } from "@/lib/ebay/publish";
import { withDeadline } from "@/lib/network";
import { shippingDefaultNames } from "@/lib/shipping-defaults";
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
      return NextResponse.json({
        ok: true,
        options: { ...(await fetchAccountOptions(token)), defaults: shippingDefaultNames() },
      });
    } catch (e) {
      return NextResponse.json(
        { ok: false, error: (e as Error).message },
        { status: 502 },
      );
    }
  });
}
