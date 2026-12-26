import { NextRequest, NextResponse } from "next/server";
import { accessDenied } from "@/lib/api-guard";
import { getClient } from "@/lib/openai";
import { isAllowedModel, REVIEW_MODEL } from "@/lib/models";

const MODELS: Record<string, { displayName: string; description: string }> = {
  [REVIEW_MODEL]: {
    displayName: "GPT-6.3 Astra",
    description: "Recommended for reviewing finished listings.",
  },
  "gpt-6-astra": {
    displayName: "GPT-6 Astra",
    description: "Most capable model — best for rare or complex items. Premium pricing.",
  },
  "gpt-6-sol": {
    displayName: "GPT-6 Sol",
    description: "Strong quality at a moderate price. Recommended for sorting and listings.",
  },
  "gpt-6-luna": {
    displayName: "GPT-6 Luna",
    description: "Fastest and cheapest. Fine for sorting; may miss details in listings.",
  },
};

const SORT_DEFAULT     = "gpt-6-sol";
const ANALYSIS_DEFAULT = "gpt-6-sol";

export interface ModelOption {
  id: string;
  displayName: string;
  description: string;
  isDefault: boolean;
}

interface ModelsPayload {
  sortModels: ModelOption[];
  analysisModels: ModelOption[];
  reviewModels: ModelOption[];
}

let cache: ModelsPayload | null = null;
let cacheAt = 0;
const CACHE_TTL = 60 * 60 * 1000; // 1 hour

function toOption(id: string): ModelOption {
  return {
    id,
    displayName: MODELS[id]?.displayName ?? id,
    description: MODELS[id]?.description ?? "Model available from OpenAI.",
    isDefault: false, // set below
  };
}

function buildPayload(ids: string[]): ModelsPayload {
  // Only offer models the call routes will actually accept (lib/models.ts), so
  // the UI never shows a model the server would reject.
  const usable = ids.filter(isAllowedModel);

  const sortModels = usable.map((id) => ({ ...toOption(id), isDefault: id === SORT_DEFAULT }));
  const analysisModels = usable.map((id) => ({ ...toOption(id), isDefault: id === ANALYSIS_DEFAULT }));

  // If the default wasn't in the list, mark the first entry as default.
  if (sortModels.length && !sortModels.some((m) => m.isDefault)) sortModels[0].isDefault = true;
  if (analysisModels.length && !analysisModels.some((m) => m.isDefault)) analysisModels[0].isDefault = true;

  const reviewModels = [...new Set([REVIEW_MODEL, ...usable])].filter(isAllowedModel)
    .map((id) => ({ ...toOption(id), isDefault: id === REVIEW_MODEL }));
  reviewModels.push({ id: "off", displayName: "Off", description: "Skip listing reviews.", isDefault: !isAllowedModel(REVIEW_MODEL) });
  return { sortModels, analysisModels, reviewModels };
}

// Used when the OpenAI models API call fails or returns nothing usable.
const FALLBACK = buildPayload(Object.keys(MODELS));

export async function GET(req: NextRequest) {
  const denied = accessDenied(req);
  if (denied) return denied;
  const now = Date.now();
  if (cache && now - cacheAt < CACHE_TTL) {
    return NextResponse.json(cache);
  }

  try {
    const ids: string[] = [];
    for await (const m of getClient().models.list()) ids.push(m.id);
    // Keep the curated order rather than the API's.
    const known = Object.keys(MODELS).filter((id) => ids.includes(id));
    const payload = buildPayload([...known, ...ids.filter((id) => !MODELS[id])]);
    cache = payload.sortModels.length ? payload : FALLBACK;
    cacheAt = now;
    return NextResponse.json(cache);
  } catch {
    return NextResponse.json(FALLBACK);
  }
}
