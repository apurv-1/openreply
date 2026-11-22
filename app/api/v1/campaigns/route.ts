/**
 * POST /api/v1/campaigns
 *
 * Internal API for the reel publisher: creates the reply campaign for one
 * posted reel, or returns the one that already exists for that account and
 * post. Repeating the same request is safe, so the publisher can retry freely.
 *
 * 201 {id, created: true, warnings} when a campaign was created.
 * 200 {id, created: false, warnings} when one already existed.
 */

import { NextRequest, NextResponse } from "next/server";
import { authorizeInternalApi } from "@/lib/internal-auth";
import {
  findInstagramAccountByExternalId,
  findYouTubeChannelByExternalId,
  isInstagramConnected,
  isYouTubeConnected,
} from "@/lib/campaigns/accounts";
import { createOrGetPostCampaign } from "@/lib/campaigns/create";
import { formatIssues, v1CampaignSchema } from "@/lib/campaigns/schema";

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

  const parsed = v1CampaignSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", issues: formatIssues(parsed.error) },
      { status: 400 }
    );
  }
  const input = parsed.data;

  const account =
    input.platform === "instagram"
      ? await findInstagramAccountByExternalId(input.externalAccountId).then(
          (found) => (found && isInstagramConnected(found) ? found : null)
        )
      : await findYouTubeChannelByExternalId(input.externalAccountId).then(
          (found) => (found && isYouTubeConnected(found) ? found : null)
        );
  if (!account) {
    return NextResponse.json(
      { error: "Account not connected" },
      { status: 404 }
    );
  }

  const { automation, created, warnings } = await createOrGetPostCampaign({
    workspaceId: account.workspaceId,
    accountDbId: account.id,
    body: input,
  });

  return NextResponse.json(
    { id: automation.id, created, warnings },
    { status: created ? 201 : 200 }
  );
}
