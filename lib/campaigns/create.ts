/**
 * Creating campaigns.
 *
 * The dashboard's session API and the internal /api/v1 API both create
 * Instagram campaigns through createInstagramCampaign, so the two paths store
 * the same fields the same way. YouTube campaigns are only created through
 * /api/v1, with createYouTubeCampaign.
 */

import type { z } from "zod";
import type {
  Automation,
  Prisma,
  PrismaClient,
  TrackedLink,
} from "@/app/generated/prisma/client";
import { lockForTransaction } from "@/lib/db/advisory-lock";
import { prisma } from "@/lib/db/client";
import { generateReportShareSlug } from "@/lib/reports/share";
import { generateTrackedLinkSlug } from "@/lib/tracking/server";
import type {
  V1CampaignInput,
  V1InstagramCampaignInput,
  V1YouTubeCampaignInput,
  createAutomationSchema,
} from "./schema";

type Db = PrismaClient | Prisma.TransactionClient;

export type CreateAutomationInput = z.output<typeof createAutomationSchema>;

/**
 * Creates one Instagram campaign, with its tracked links, for an account the
 * caller has already resolved inside the workspace.
 */
export async function createInstagramCampaign(
  db: Db,
  args: {
    workspaceId: string;
    instagramAccountId: string;
    input: CreateAutomationInput;
  }
): Promise<Automation & { trackedLinks: TrackedLink[] }> {
  const { workspaceId, instagramAccountId, input } = args;
  const { trackedDestinationUrl, secondaryDestinationUrl, secondaryButtonLabel } =
    input;

  // The primary link's button title comes from `linkButtonLabel`; the second
  // link stores its own button title in the tracked link's `label` field.
  const linkCreates: {
    workspaceId: string;
    slug: string;
    label: string;
    destinationUrl: string;
  }[] = [];
  if (trackedDestinationUrl) {
    linkCreates.push({
      workspaceId,
      slug: generateTrackedLinkSlug(),
      label: "Primary campaign link",
      destinationUrl: trackedDestinationUrl,
    });
  }
  if (secondaryDestinationUrl) {
    linkCreates.push({
      workspaceId,
      slug: generateTrackedLinkSlug(),
      label: secondaryButtonLabel?.trim() || "Open link",
      destinationUrl: secondaryDestinationUrl,
    });
  }

  const { pendingNextReel, matchAnyPost, matchAnyWord, openingDmEnabled } =
    input;
  // A post is only stored for the "specific post" trigger.
  const isSpecificPost = !pendingNextReel && !matchAnyPost;
  const publicReplyList = (
    input.publicReplyMessages.length > 0
      ? input.publicReplyMessages
      : input.publicReplyMessage
        ? [input.publicReplyMessage]
        : []
  )
    .map((m) => m.trim())
    .filter(Boolean);

  return db.automation.create({
    data: {
      name: input.name,
      goal: input.goal,
      // A next-reel campaign has no post yet; the cron binds it once a reel is posted.
      postId: isSpecificPost ? input.postId : null,
      postUrl: isSpecificPost ? input.postUrl : null,
      pendingNextReel,
      matchAnyPost,
      keywords: matchAnyWord ? [] : input.keywords,
      matchAnyWord,
      dmMessage: input.dmMessage,
      openingDmEnabled,
      openingDmMessage: openingDmEnabled ? input.openingDmMessage || null : null,
      openingDmButtonLabel: openingDmEnabled
        ? input.openingDmButtonLabel || null
        : null,
      linkButtonLabel: input.linkButtonLabel || null,
      requireFollow: input.requireFollow,
      followPromptMessage: input.requireFollow
        ? input.followPromptMessage || null
        : null,
      followPromptButtonLabel: input.requireFollow
        ? input.followPromptButtonLabel || null
        : null,
      followUpEnabled: input.followUpEnabled,
      followUpMessage: input.followUpEnabled
        ? input.followUpMessage || null
        : null,
      publicReplyEnabled: input.publicReplyEnabled,
      publicReplyMessages: input.publicReplyEnabled ? publicReplyList : [],
      publicReplyMessage: input.publicReplyEnabled
        ? publicReplyList[0] ?? input.publicReplyMessage ?? null
        : null,
      replyContext: input.replyContext ?? null,
      isActive: input.isActive,
      wholeWordMatch: input.wholeWordMatch,
      workspaceId,
      instagramAccountId,
      reportShareSlug: generateReportShareSlug(),
      ...(linkCreates.length > 0
        ? { trackedLinks: { create: linkCreates } }
        : {}),
    },
    include: {
      trackedLinks: true,
    },
  });
}

/**
 * Creates one YouTube reply campaign on a video. It has no DM: every match
 * gets a public reply from the rotation list.
 */
export async function createYouTubeCampaign(
  db: Db,
  args: {
    workspaceId: string;
    youtubeChannelId: string;
    input: Pick<
      V1YouTubeCampaignInput,
            | "name"
      | "postId"
      | "postUrl"
      | "keywords"
      | "matchAnyWord"
      | "publicReplies"
      | "replyContext"
    >;
  }
): Promise<Automation> {
  const { workspaceId, youtubeChannelId, input } = args;
  return db.automation.create({
    data: {
      platform: "YOUTUBE",
      workspaceId,
      youtubeChannelId,
      name: input.name,
      postId: input.postId,
      postUrl: input.postUrl ?? null,
      pendingNextReel: false,
      matchAnyPost: false,
      keywords: input.matchAnyWord ? [] : input.keywords,
      matchAnyWord: input.matchAnyWord,
      wholeWordMatch: true,
      dmMessage: null,
      publicReplyEnabled: true,
      publicReplyMessages: input.publicReplies ?? [],
      publicReplyMessage: input.publicReplies?.[0] ?? null,
      replyContext: input.replyContext ?? null,
      isActive: true,
      // Reports show DM metrics, so a YouTube campaign has none to share.
      reportShareEnabled: false,
      reportShareSlug: generateReportShareSlug(),
    },
  });
}

/** Stores a newer replyContext on an existing campaign. */
async function syncReplyContext(
  db: Db,
  automation: Automation,
  replyContext: string | undefined
): Promise<Automation> {
  if (!replyContext || replyContext === automation.replyContext) return automation;
  return db.automation.update({
    where: { id: automation.id },
    data: { replyContext },
  });
}

/** Maps a v1 request body onto the session API's create input. */
export function v1ToInstagramInput(
  body: V1InstagramCampaignInput
): CreateAutomationInput {
  return {
    name: body.name,
    postId: body.postId,
    postUrl: body.postUrl,
    pendingNextReel: false,
    matchAnyPost: false,
    keywords: body.keywords,
    matchAnyWord: body.matchAnyWord,
    dmMessage: body.dmMessage,
    trackedDestinationUrl: body.linkUrl ?? "",
    linkButtonLabel: body.linkLabel,
    openingDmEnabled: Boolean(body.openingDm),
    openingDmMessage: body.openingDm?.message,
    openingDmButtonLabel: body.openingDm?.button,
    requireFollow: body.requireFollow,
    followPromptMessage: body.followPrompt?.message,
    followPromptButtonLabel: body.followPrompt?.button,
    followUpEnabled: false,
    publicReplyEnabled: true,
    publicReplyMessages: body.publicReplies ?? [],
    replyContext: body.replyContext,
    isActive: true,
    wholeWordMatch: true,
  };
}

/**
 * Returns the campaign on this account and post, creating it first if there is
 * none. Calls for the same account and post are serialised by an advisory lock,
 * so a retried request never creates a second campaign.
 *
 * There is deliberately no unique index on (account, post): the dashboard's
 * "Duplicate" action creates a paused copy on the same post on purpose. When
 * several campaigns exist, the oldest one is returned.
 *
 * An existing campaign is returned as it is, even if the body differs. The
 * request only seeds the campaign; later edits happen in the dashboard. The
 * one exception is replyContext: the publisher owns what the post says, so a
 * request that sends one replaces the stored context.
 */
export async function createOrGetPostCampaign(args: {
  workspaceId: string;
  /** The InstagramAccount id or the YouTubeChannel id, by platform. */
  accountDbId: string;
  body: V1CampaignInput;
}): Promise<{ automation: Automation; created: boolean; warnings: string[] }> {
  const { workspaceId, accountDbId, body } = args;

  return prisma.$transaction(async (tx) => {
    await lockForTransaction(
      tx,
      `campaign:${body.platform}:${accountDbId}:${body.postId}`
    );

    if (body.platform === "youtube") {
      const existing = await tx.automation.findFirst({
        where: { youtubeChannelId: accountDbId, postId: body.postId },
        orderBy: { createdAt: "asc" },
      });
      // YouTube has no any-post or next-reel campaigns, so nothing can overlap.
      if (existing) {
        const automation = await syncReplyContext(tx, existing, body.replyContext);
        return { automation, created: false, warnings: [] };
      }
      const automation = await createYouTubeCampaign(tx, {
        workspaceId,
        youtubeChannelId: accountDbId,
        input: body,
      });
      return { automation, created: true, warnings: [] };
    }

    const existing = await tx.automation.findFirst({
      where: { instagramAccountId: accountDbId, postId: body.postId },
      orderBy: { createdAt: "asc" },
    });

    const automation = existing
      ? await syncReplyContext(tx, existing, body.replyContext)
      : await createInstagramCampaign(tx, {
        workspaceId,
        instagramAccountId: accountDbId,
        input: v1ToInstagramInput(body),
      });

    const warnings = await overlapWarnings(tx, accountDbId, automation.id);
    return { automation, created: !existing, warnings };
  });
}

/**
 * Warns about other campaigns on the same account that can also act on this
 * post's comments. Warnings never block creation.
 */
async function overlapWarnings(
  tx: Prisma.TransactionClient,
  instagramAccountId: string,
  automationId: string
): Promise<string[]> {
  const others = await tx.automation.findMany({
    where: {
      instagramAccountId,
      isActive: true,
      id: { not: automationId },
      OR: [{ matchAnyPost: true }, { pendingNextReel: true }],
    },
    select: { name: true, matchAnyPost: true, pendingNextReel: true },
    orderBy: { createdAt: "asc" },
  });

  const warnings: string[] = [];
  for (const other of others) {
    if (other.matchAnyPost) {
      warnings.push(
        `Active campaign "${other.name}" matches comments on any post, so a matching comment on this reel can get two replies and two DMs.`
      );
    }
    if (other.pendingNextReel) {
      warnings.push(
        `Campaign "${other.name}" is waiting for the next reel, so attach-next-reel may bind it to this reel as well.`
      );
    }
  }
  return warnings;
}
