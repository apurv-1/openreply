/**
 * The work behind POST /api/v1/campaigns, separate from how the request
 * arrived.
 *
 * Two callers run this same code: the route, after it has checked the bearer
 * and parsed the JSON, and the publisher puller (lib/publisher/pull.ts), which
 * fetches the same request bodies from the reel publisher's outbox.
 */

import {
  findInstagramAccountByExternalId,
  findYouTubeChannelByExternalId,
  isInstagramConnected,
  isYouTubeConnected,
} from "@/lib/campaigns/accounts";
import { createOrGetPostCampaign } from "@/lib/campaigns/create";
import { formatIssues, v1CampaignSchema } from "@/lib/campaigns/schema";

export interface V1Result {
  status: number;
  data: unknown;
}

/**
 * Creates the reply campaign for one posted reel, or returns the one that
 * already exists for that account and post.
 *
 * 201 {id, created: true, warnings} when a campaign was created.
 * 200 {id, created: false, warnings} when one already existed.
 * 400 {error: "Invalid input", issues} when the body fails validation.
 * 404 {error: "Account not connected"} when the account is unknown or disconnected.
 */
export async function applyV1CampaignRequest(body: unknown): Promise<V1Result> {
  const parsed = v1CampaignSchema.safeParse(body);
  if (!parsed.success) {
    return {
      status: 400,
      data: { error: "Invalid input", issues: formatIssues(parsed.error) },
    };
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
    return { status: 404, data: { error: "Account not connected" } };
  }

  const { automation, created, warnings } = await createOrGetPostCampaign({
    workspaceId: account.workspaceId,
    accountDbId: account.id,
    body: input,
  });

  return {
    status: created ? 201 : 200,
    data: { id: automation.id, created, warnings },
  };
}
