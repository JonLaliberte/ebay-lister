import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { getSetting, setSetting } from "@/lib/server/settings";
import { isAllowedModel } from "@/lib/models";
import { errorResponse, jsonError, readJson } from "@/lib/server/http";

// The model picker's choice, saved on the server so jobs use it.
// null (or no saved value) means the pipeline's default model.
async function current() {
  const sortModel = await getSetting<string | null>("sort_model", null);
  const analysisModel = await getSetting<string | null>("analysis_model", null);
  const reviewModel = await getSetting<string | null>("review_model", null);
  return {
    ...(reviewModel ? { reviewModel } : {}),
    ok: true,
    ...(sortModel ? { sortModel } : {}),
    ...(analysisModel ? { analysisModel } : {}),
  };
}

export async function GET(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  try {
    return NextResponse.json(await current());
  } catch (e) {
    return errorResponse("settings-models", e);
  }
}

export async function PUT(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;
  const body = await readJson(req);
  if (!body || typeof body !== "object" || Array.isArray(body))
    return jsonError(400, "INVALID", "Send { sortModel?, analysisModel?, reviewModel? }.");
  const { sortModel, analysisModel, reviewModel, ...extra } = body as Record<
    string,
    unknown
  >;
  if (Object.keys(extra).length > 0)
    return jsonError(400, "INVALID", "Send { sortModel?, analysisModel?, reviewModel? }.");
  for (const model of [sortModel, analysisModel, reviewModel === "off" ? null : reviewModel]) {
    if (model !== undefined && model !== null && !isAllowedModel(model))
      return jsonError(400, "INVALID_MODEL", "That model isn't allowed.");
  }
  try {
    if (reviewModel !== undefined) await setSetting("review_model", reviewModel);
    if (sortModel !== undefined) await setSetting("sort_model", sortModel);
    if (analysisModel !== undefined)
      await setSetting("analysis_model", analysisModel);
    return NextResponse.json(await current());
  } catch (e) {
    return errorResponse("settings-models", e);
  }
}
