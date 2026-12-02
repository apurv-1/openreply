import { NextRequest, NextResponse } from "next/server";
import { authorizeCron } from "@/lib/internal-auth";
import { pullPublisherCampaigns } from "@/lib/publisher/pull";

/**
 * Pulls campaign requests from the reel publisher and checks in with it.
 *
 * The publisher runs on Cloudflare and cannot call openreply's /api/v1 API, so
 * openreply fetches the requests itself (lib/publisher/pull.ts). Runs every 5
 * minutes from docker/cron/crontab. A failed exchange answers 502, so the cron
 * log shows it as failed.
 */

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const denied = authorizeCron(request);
  if (denied) return denied;

  const summary = await pullPublisherCampaigns();
  if (summary.error) {
    return NextResponse.json(
      { success: false, error: summary.error, data: summary },
      { status: 502 }
    );
  }
  return NextResponse.json({ success: true, data: summary });
}
