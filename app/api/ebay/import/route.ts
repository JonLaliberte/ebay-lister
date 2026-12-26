import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { guardApiRequest } from "@/lib/api-guard";
import { ImportError } from "@/lib/ebay/import";
import { jsonError, readJson, errorResponse } from "@/lib/server/http";
import {
  preview,
  importOne,
  discardImport,
} from "@/lib/server/import-listings";
import { getProviders } from "@/lib/server/providers";

const action = z.union([
  z.strictObject({ discard: z.string().regex(/^\d{1,32}$/), jobId: z.uuid() }),
  z.strictObject({ preview: z.literal(true) }),
  z.strictObject({
    listingId: z.string().regex(/^\d{1,32}$/),
    confirm: z.literal(true),
  }),
]);
export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const request = action.safeParse(await readJson(req));
  if (!request.success)
    return jsonError(400, "INVALID", "Choose a listing to import.");
  try {
    if ("discard" in request.data) {
      await discardImport(request.data.discard, request.data.jobId);
      return NextResponse.json({ ok: true });
    }
    const provider = getProviders();
    const token = await provider.ebayAccessToken();
    if (!token)
      return jsonError(422, "CONNECT", "Connect eBay in Settings first.");
    const api = provider.ebayImport(token);
    const data =
      "preview" in request.data
        ? await preview(api)
        : await importOne(api, request.data.listingId);
    return NextResponse.json({ ok: true, ...data });
  } catch (e) {
    if (e instanceof ImportError) return jsonError(422, "IMPORT", e.message);
    return errorResponse("ebay-import", e);
  }
}
