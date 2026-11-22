/**
 * GET /api/v1/accounts?platform=instagram&externalId=<user_id>
 * GET /api/v1/accounts?platform=youtube&externalId=<channel id>
 *
 * Internal API for the reel publisher: reports whether openreply has the
 * account connected, so the publisher can refuse to post when the reply
 * campaign could not be created.
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { authorizeInternalApi } from "@/lib/internal-auth";
import {
  findInstagramAccountByExternalId,
  findYouTubeChannelByExternalId,
  isInstagramConnected,
  isYouTubeConnected,
} from "@/lib/campaigns/accounts";
import { formatIssues } from "@/lib/campaigns/schema";

export const dynamic = "force-dynamic";

const querySchema = z.object({
  platform: z.enum(["instagram", "youtube"]),
  externalId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid id"),
});

export async function GET(request: NextRequest) {
  const denied = authorizeInternalApi(request);
  if (denied) return denied;

  const params = request.nextUrl.searchParams;
  const parsed = querySchema.safeParse({
    platform: params.get("platform") ?? undefined,
    externalId: params.get("externalId") ?? undefined,
  });
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", issues: formatIssues(parsed.error) },
      { status: 400 }
    );
  }

  if (parsed.data.platform === "youtube") {
    const channel = await findYouTubeChannelByExternalId(parsed.data.externalId);
    if (!channel) {
      return NextResponse.json({ connected: false }, { status: 404 });
    }
    return NextResponse.json({
      connected: isYouTubeConnected(channel),
      name: channel.title,
    });
  }

  const account = await findInstagramAccountByExternalId(parsed.data.externalId);
  if (!account) {
    return NextResponse.json({ connected: false }, { status: 404 });
  }

  return NextResponse.json({
    connected: isInstagramConnected(account),
    name: account.username,
    tokenExpiresAt: account.tokenExpiresAt,
    webhookSubscribed: account.webhookSubscribed,
  });
}
