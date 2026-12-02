/**
 * POST /api/v1/campaigns
 *
 * Internal API for the reel publisher: creates the reply campaign for one
 * posted reel, or returns the one that already exists for that account and
 * post. Repeating the same request is safe, so the publisher can retry freely.
 *
 * The publisher on Cloudflare cannot call this route, because it refuses
 * tunnel traffic. openreply pulls the same requests from the publisher instead
 * (lib/publisher/pull.ts), and both paths run applyV1CampaignRequest.
 *
 * 201 {id, created: true, warnings} when a campaign was created.
 * 200 {id, created: false, warnings} when one already existed.
 */

import { NextRequest, NextResponse } from "next/server";
import { authorizeInternalApi } from "@/lib/internal-auth";
import { applyV1CampaignRequest } from "@/lib/campaigns/v1";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  const denied = authorizeInternalApi(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const { status, data } = await applyV1CampaignRequest(body);
  return NextResponse.json(data, { status });
}
