import { NextRequest, NextResponse } from "next/server";
import { guardApiRequest } from "@/lib/api-guard";
import { postedEngagement } from "@/lib/server/posted-engagement";

export async function POST(req: NextRequest) {
  const denied = guardApiRequest(req);
  if (denied) return denied;

  return NextResponse.json(await postedEngagement());
}
