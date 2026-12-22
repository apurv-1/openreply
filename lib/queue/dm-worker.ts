import { DelayedError, Worker, type Job } from "bullmq";
import {
  getRedisConnection,
  POSTBACK_JOB_NAME,
  type DmQueueJob,
  type ProcessCommentJob,
  type ProcessPostbackJob,
} from "./client";
import { prisma } from "@/lib/db/client";
import {
  MetaApiError,
  RateLimitError,
  getUserFollowStatus,
  sendCommentReply,
  sendDirectMessage,
  sendDirectMessageWithButton,
  sendDirectMessageWithLinkButton,
  sendPrivateReply,
  sendPrivateReplyWithButton,
  sendPrivateReplyWithLinkButton,
} from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { matchKeywords } from "@/lib/utils/keyword-matcher";
import {
  DM_INTERVAL_MS,
  pauseDMs,
  recordDMAccepted,
  reserveDMSlot,
} from "@/lib/utils/rate-limiter";
import {
  releaseWorkspaceDMReservation,
  reserveWorkspaceDMSend,
} from "@/lib/billing/usage";
import { recordWorkerAlert } from "@/lib/ops/worker-health";
import { reserveInstagramPublicReply } from "@/lib/campaigns/reply-rotation";
import { writeReply } from "@/lib/replies/writer";
import { asInstagramCampaign } from "@/lib/campaigns/platform";
import {
  buildTrackedUrl,
  renderMessageWithTracking,
  renderMessageWithoutLink,
} from "@/lib/tracking/message";
import {
  DEFAULT_FOLLOW_BUTTON,
  DEFAULT_FOLLOW_PROMPT,
  FOLLOW_RECHECK_MESSAGE,
} from "@/lib/campaigns/follow-gate";

const BACKOFF_DELAYS = [5 * 60 * 1000, 15 * 60 * 1000, 45 * 60 * 1000];

// Instagram accepts a first DM for 7 days after the comment. Stop a day early.
const DM_WINDOW_MS = 6 * 24 * 60 * 60 * 1000;

function formatError(error: unknown): string {
  if (error instanceof MetaApiError) {
    return `Meta API Error ${error.code}: ${error.message}`;
  }
  if (error instanceof Error) {
    return error.message;
  }
  return "Unknown error";
}

type WorkerTrackedLink = {
  slug: string;
  label: string | null;
  destinationUrl: string;
};

/**
 * Build the tappable link buttons for a DM. The first link uses the campaign's
 * `linkButtonLabel`; each additional link uses its own stored `label`. Capped at
 * Meta's 3-button limit for a button template.
 */
function buildLinkButtons(
  trackedLinks: WorkerTrackedLink[],
  primaryLabel: string | null
): { title: string; url: string }[] {
  return trackedLinks.slice(0, 3).map((link, index) => ({
    url: buildTrackedUrl(link.slug),
    title: (index === 0 ? primaryLabel : link.label) || link.label || "Open link",
  }));
}

/**
 * Fallback text when Meta rejects the button template: render the primary link
 * inline, then append any extra tracked URLs on their own lines so no link is
 * lost.
 */
function buildInlineLinkFallback(
  message: string,
  commenterName: string | null | undefined,
  trackedLinks: WorkerTrackedLink[],
  bodyText: string
): string {
  const base =
    renderMessageWithTracking({ message, commenterName, trackedLinks }) ||
    bodyText;
  const extraUrls = trackedLinks.slice(1).map((link) => buildTrackedUrl(link.slug));
  return extraUrls.length > 0 ? `${base}\n${extraUrls.join("\n")}` : base;
}

async function processComment(
  job: Job<ProcessCommentJob>,
  token?: string
): Promise<void> {
  const {
    instagramAccountId,
    commentId,
    commentText,
    commenterId,
    commenterName,
    mediaId,
  } = job.data;
  // The turn this job waited for. The first DM it sends uses it up.
  let heldSlot = job.data.dmSlotAt;
  // Set when a DM has to wait; the whole job then moves to that time.
  let resumeAt: number | null = null;
  // Campaigns that took this comment as a trigger for a DM.
  const triggeredIds: string[] = [];

  const automations = await prisma.automation.findMany({
    where: {
      // Match campaigns bound to this specific post, plus any-post campaigns.
      OR: [{ postId: mediaId }, { matchAnyPost: true }],
      platform: "INSTAGRAM",
      isActive: true,
      instagramAccount: {
        instagramId: instagramAccountId,
      },
    },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        select: {
          slug: true,
          label: true,
          destinationUrl: true,
        },
        orderBy: { createdAt: "asc" },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  for (const row of automations) {
    const automation = asInstagramCampaign(row);
    if (!automation) continue;

    // "Any word" campaigns fire on every comment; otherwise require a keyword hit.
    const matchResult = automation.matchAnyWord
      ? { matched: true, matchedKeyword: null }
      : matchKeywords(
          commentText,
          automation.keywords,
          automation.wholeWordMatch
        );

    if (!matchResult.matched) {
      continue;
    }
    triggeredIds.push(automation.id);

    const existingLog = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId,
        },
      },
    });

    const alreadyDmd = existingLog?.status === "SENT";
    const alreadyPublicReplied = Boolean(existingLog?.publicReplySentAt);
    const needsDm = !alreadyDmd;

    // Skip only when there is genuinely nothing left to do. A comment whose DM
    // already sent but whose public reply never posted (e.g. it hit a rate
    // limit) must still come back so the public reply can be retried.
    if (existingLog?.status === "SKIPPED_PLAN_LIMIT") continue;
    if (alreadyDmd && (alreadyPublicReplied || !automation.publicReplyEnabled)) {
      continue;
    }

    if (!automation.instagramAccount.accessToken) {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        create: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          matchedKeyword: matchResult.matchedKeyword,
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
        update: {
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        },
      });
      continue;
    }

    let accessToken: string;
    try {
      accessToken = decryptToken(automation.instagramAccount.accessToken);
    } catch {
      await prisma.dmLog.upsert({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        create: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          matchedKeyword: matchResult.matchedKeyword,
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
        update: {
          status: "FAILED",
          errorMessage: "Failed to decrypt Instagram access token",
        },
      });
      continue;
    }

    // Ensure a log row exists before the public reply leg (which updates it).
    // Only (re)set PENDING when the DM will actually be attempted, so a prior
    // SENT is never clobbered while we come back just to retry the public reply.
    if (!existingLog) {
      await prisma.dmLog.create({
        data: {
          workspaceId: automation.workspaceId,
          automationId: automation.id,
          instagramAccountId: automation.instagramAccountId,
          commenterId,
          commenterName,
          commentText,
          commentId,
          matchedKeyword: matchResult.matchedKeyword,
          status: "PENDING",
          attempts: job.attemptsMade + 1,
        },
      });
    } else if (needsDm) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: { automationId: automation.id, commentId },
        },
        data: {
          status: "PENDING",
          attempts: job.attemptsMade + 1,
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: null,
        },
      });
    }

    // The public reply tells the commenter their DM was sent, so it is posted
    // only once Instagram has accepted the DM. A failure here never affects the
    // DM. Idempotent across retries via publicReplySentAt.
    const replyPool =
      automation.publicReplyMessages.length > 0
        ? automation.publicReplyMessages
        : automation.publicReplyMessage
          ? [automation.publicReplyMessage]
          : [];
    const postPublicReply = async () => {
      if (
        !automation.publicReplyEnabled ||
        replyPool.length === 0 ||
        existingLog?.publicReplySentAt
      ) {
        return;
      }
      try {
        // Least-used text first, recorded before sending so a retry reuses it.
        const chosen =
          existingLog?.publicReplyText ??
          (await reserveInstagramPublicReply({
            automationId: automation.id,
            commentId,
            replies: replyPool,
          }));
        const publicReply = renderMessageWithTracking({
          message: chosen,
          commenterName,
          trackedLinks: automation.trackedLinks,
        });
        await sendCommentReply(accessToken, commentId, publicReply);
        await prisma.dmLog.update({
          where: {
            automationId_commentId: { automationId: automation.id, commentId },
          },
          data: { publicReplySentAt: new Date(), publicReplyError: null },
        });
      } catch (error) {
        console.error(
          "[DM Worker] Public comment reply failed:",
          formatError(error)
        );
        await prisma.dmLog
          .update({
            where: {
              automationId_commentId: { automationId: automation.id, commentId },
            },
            data: { publicReplyError: formatError(error) },
          })
          .catch(() => {});
      }
    };

    // DM already sent on an earlier pass, so only the public reply is left.
    if (!needsDm) {
      await postPublicReply();
      continue;
    }

    // Leaves this comment's DM waiting until `sendAt`, or gives it up when that
    // is past the time Instagram accepts it.
    const waitForSlot = async (sendAt: number) => {
      const firstSeen = existingLog?.createdAt.getTime() ?? Date.now();
      const expired = sendAt > firstSeen + DM_WINDOW_MS;
      await prisma.dmLog.update({
        where: {
          automationId_commentId: { automationId: automation.id, commentId },
        },
        data: expired
          ? {
              status: "SKIPPED_RATE_LIMIT",
              errorMessage: "Instagram's DM limit lasted past its 7-day window",
            }
          : {
              status: "PENDING",
              errorMessage: `Waiting for Instagram's DM limit until ${new Date(sendAt).toISOString()}`,
            },
      });
      if (!expired) resumeAt = Math.min(resumeAt ?? sendAt, sendAt);
    };

    const usage = await reserveWorkspaceDMSend(automation.workspaceId);
    if (!usage.allowed) {
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "SKIPPED_PLAN_LIMIT",
          matchedKeyword: matchResult.matchedKeyword,
          errorMessage: `Monthly DM limit reached (${usage.limit})`,
        },
      });
      continue;
    }

    let waitUntil: number | null;
    try {
      waitUntil = await reserveDMSlot(instagramAccountId, heldSlot);
      heldSlot = undefined;
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
      });
      throw error;
    }

    if (waitUntil !== null) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );
      await waitForSlot(waitUntil);
      continue;
    }

    // With an opening DM, the private reply is a button message; tapping it
    // fires a postback that delivers the reveal (see processPostback). Without
    // one, we send the reveal text directly as today.
    const useOpeningDm =
      automation.openingDmEnabled &&
      Boolean(automation.openingDmMessage) &&
      Boolean(automation.openingDmButtonLabel);

    // Follow-gating: the link is revealed only after a follow. When an opening
    // DM is enabled it comes FIRST, and its button routes into the follow check
    // (opening DM → follow gate → link). Without an opening DM, we check follow
    // status at comment time: confirmed followers get the link now, everyone
    // else gets the "follow me first" prompt (re-verified on tap).
    let sendFollowPrompt = false;
    if (automation.requireFollow && !useOpeningDm) {
      const alreadyFollows = await getUserFollowStatus(accessToken, commenterId);
      sendFollowPrompt = alreadyFollows !== true;
    }

    try {
      if (useOpeningDm) {
        const openingText = renderMessageWithTracking({
          message: automation.openingDmMessage as string,
          commenterName,
          trackedLinks: [],
        });
        await sendPrivateReplyWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          openingText,
          automation.openingDmButtonLabel as string,
          automation.requireFollow
            ? `followcheck:${automation.id}`
            : `reveal:${automation.id}`
        );
      } else if (sendFollowPrompt) {
        const promptText = renderMessageWithoutLink({
          message:
            automation.followPromptMessage ||
            DEFAULT_FOLLOW_PROMPT,
          commenterName,
        });
        await sendPrivateReplyWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          promptText,
          automation.followPromptButtonLabel || DEFAULT_FOLLOW_BUTTON,
          `followcheck:${automation.id}`
        );
      } else if (automation.trackedLinks.length > 0) {
        // Try button template first; if Meta rejects it, fall back to inline links.
        const bodyText =
          renderMessageWithoutLink({
            message: automation.dmMessage,
            commenterName,
          }) || "Here's your link:";
        const buttons = buildLinkButtons(
          automation.trackedLinks,
          automation.linkButtonLabel
        );

        try {
          await sendPrivateReplyWithLinkButton(
            accessToken,
            automation.instagramAccount.instagramId,
            commentId,
            bodyText,
            buttons
          );
        } catch (buttonError) {
          // A second send right after a rate limit would only be refused too.
          if (buttonError instanceof RateLimitError) throw buttonError;
          // Button template rejected; send as text with inline links instead.
          console.log(
            "[DM Worker] Button template rejected, falling back to inline link:",
            formatError(buttonError)
          );
          const fallbackMessage = buildInlineLinkFallback(
            automation.dmMessage,
            commenterName,
            automation.trackedLinks,
            bodyText
          );
          await sendPrivateReply(
            accessToken,
            automation.instagramAccount.instagramId,
            commentId,
            fallbackMessage
          );
        }
      } else {
        const dmMessage = renderMessageWithTracking({
          message: automation.dmMessage,
          commenterName,
          trackedLinks: automation.trackedLinks,
        });
        await sendPrivateReply(
          accessToken,
          automation.instagramAccount.instagramId,
          commentId,
          dmMessage
        );
      }

      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "SENT",
          dmSentAt: new Date(),
          errorMessage: null,
        },
      });
    } catch (error) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );

      // Not a failure of this DM: Instagram wants fewer of them for a while.
      // Pause them all and wait, without using up one of the job's attempts.
      if (error instanceof RateLimitError) {
        const pausedUntil = await pauseDMs(instagramAccountId);
        await recordDMPause(automation.workspaceId, pausedUntil, error);
        // One interval behind the others, so a different DM is tried first. If
        // only this one is refused, it cannot hold everyone else up.
        await waitForSlot(pausedUntil + DM_INTERVAL_MS);
        continue;
      }

      await prisma.dmLog.update({
        where: {
          automationId_commentId: {
            automationId: automation.id,
            commentId,
          },
        },
        data: {
          status: "FAILED",
          attempts: job.attemptsMade + 1,
          errorMessage: formatError(error),
        },
      });
      throw error;
    }

    await recordDMAccepted(instagramAccountId).catch((error) =>
      console.error("[DM Worker] Could not record an accepted DM:", formatError(error))
    );
    await postPublicReply();
  }

  // A DM can wait for hours. If its campaign was switched off or stopped
  // matching meanwhile, nothing above touched its row, so close it here.
  const waited = job.data.dmSlotAt !== undefined;
  if (waited) {
    await prisma.dmLog.updateMany({
      where: {
        commentId,
        status: "PENDING",
        automationId: { notIn: triggeredIds },
      },
      data: {
        status: "FAILED",
        errorMessage: "The campaign was switched off or changed while this DM waited",
      },
    });
  }

  // Wait inside the queue as the same job, so its id still blocks a redelivered
  // webhook and the wait does not count as an attempt.
  if (resumeAt !== null) {
    await job.updateData({ ...job.data, dmSlotAt: resumeAt });
    await job.moveToDelayed(resumeAt, token);
    throw new DelayedError();
  }

  // No trigger word, so no DM: the post's own campaign may still answer it in
  // public. Only the campaign bound to this post answers, so an any-post
  // campaign never adds a second reply, and only top-level comments, so the
  // writer never ends up talking to someone inside one thread. A comment that
  // waited for a DM did have the trigger word, so it is not answered here.
  if (triggeredIds.length > 0 || waited || job.data.parentId) return;
  const campaign = automations
    .map((row) => asInstagramCampaign(row))
    .find(
      (c) => c?.postId === mediaId && c.publicReplyEnabled && Boolean(c.replyContext)
    );
  if (campaign?.replyContext) {
    await replyToOrdinaryComment(
      {
        id: campaign.id,
        replyContext: campaign.replyContext,
        encryptedToken: campaign.instagramAccount.accessToken,
      },
      job.data,
      job.attemptsMade + 1
    );
  }
}

/** Leaves a trace of a pause on the diagnostics page. */
async function recordDMPause(
  workspaceId: string,
  pausedUntil: number,
  error: RateLimitError
): Promise<void> {
  const message = `Instagram refused a DM (${formatError(error)}); first DMs are paused until ${new Date(pausedUntil).toISOString()}`;
  console.warn(`[DM Worker] ${message}`);
  await prisma.operationalEvent
    .create({
      data: { workspaceId, source: "WORKER", level: "WARNING", message },
    })
    .catch((recordError) =>
      console.error("[DM Worker] Failed to record a DM pause:", formatError(recordError))
    );
}

/**
 * Answers an ordinary comment, one without a trigger word, in public with a
 * reply the reply writer wrote for it, or leaves it alone when the writer says
 * no reply is better. The outcome is kept in InstagramReplyLog, apart from the
 * DM log, so DM counts and plan limits only count DMs. A writer or Instagram
 * failure is recorded and thrown, so the job is tried again with backoff; the
 * retry posts the text already written instead of asking the model again.
 */
async function replyToOrdinaryComment(
  campaign: { id: string; replyContext: string; encryptedToken: string | null },
  data: ProcessCommentJob,
  attempt: number
): Promise<void> {
  const { commentId, commentText, commenterId, commenterName } = data;
  const where = {
    automationId_commentId: { automationId: campaign.id, commentId },
  };
  const existing = await prisma.instagramReplyLog.findUnique({ where });
  if (existing?.status === "SENT" || existing?.status === "SKIPPED") return;
  if (!existing) {
    await prisma.instagramReplyLog.create({
      data: {
        automationId: campaign.id,
        commentId,
        commenterId,
        commenterName: commenterName ?? null,
        commentText,
      },
    });
  }

  let accessToken: string;
  try {
    if (!campaign.encryptedToken) throw new Error("No Instagram access token available");
    accessToken = decryptToken(campaign.encryptedToken);
  } catch (error) {
    // Retrying cannot fix a missing or broken token, so record it and stop.
    await prisma.instagramReplyLog.update({
      where,
      data: { status: "FAILED", attempts: attempt, error: formatError(error) },
    });
    return;
  }

  try {
    let text = existing?.replyText ?? null;
    if (!text) {
      const decision = await writeReply({
        platform: "instagram",
        context: campaign.replyContext,
        comment: commentText,
        authorName: commenterName ?? null,
      });
      if (decision.action === "skip") {
        await prisma.instagramReplyLog.update({
          where,
          data: { status: "SKIPPED", replyText: decision.reason, attempts: attempt, error: null },
        });
        return;
      }
      text = decision.text;
      await prisma.instagramReplyLog.update({ where, data: { replyText: text } });
    }
    const sent = await sendCommentReply(accessToken, commentId, text);
    await prisma.instagramReplyLog.update({
      where,
      data: { status: "SENT", replyId: sent.id, attempts: attempt, error: null },
    });
  } catch (error) {
    console.error("[DM Worker] Ordinary comment reply failed:", formatError(error));
    await prisma.instagramReplyLog
      .update({
        where,
        data: { status: "FAILED", attempts: attempt, error: formatError(error) },
      })
      .catch(() => {});
    throw error;
  }
}

/**
 * Deliver the reveal message after a user taps an opening DM's button.
 * The postback payload is `reveal:<automationId>`; the sender is the user's
 * IGSID (same id as their comment author id), which we DM directly.
 */
async function processPostback(job: Job<ProcessPostbackJob>): Promise<void> {
  const { instagramAccountId, userId, payload, fallback } = job.data;

  const isFollowCheck = payload.startsWith("followcheck:");
  if (!isFollowCheck && !payload.startsWith("reveal:")) return;
  const automationId = payload.slice(
    isFollowCheck ? "followcheck:".length : "reveal:".length
  );

  const row = await prisma.automation.findFirst({
    where: { id: automationId, isActive: true, platform: "INSTAGRAM" },
    include: {
      instagramAccount: true,
      workspace: true,
      trackedLinks: {
        select: { slug: true, label: true, destinationUrl: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  const automation = row ? asInstagramCampaign(row) : null;
  if (
    !automation ||
    automation.instagramAccount.instagramId !== instagramAccountId ||
    !automation.instagramAccount.accessToken
  ) {
    return;
  }

  // Duplicate sends are enabled: every button tap re-sends the reveal
  // instead of only firing once per person.
  const dedupeId = `reveal:${userId}`;

  if (fallback) {
    const existingReveal = await prisma.dmLog.findUnique({
      where: {
        automationId_commentId: {
          automationId: automation.id,
          commentId: dedupeId,
        },
      },
    });
    if (existingReveal?.status === "SENT") return;
  }

  // Personalize {username} from the opening DM log for this user, if present.
  const openingLog = await prisma.dmLog.findFirst({
    where: { automationId: automation.id, commenterId: userId },
    select: { commenterName: true },
  });
  const commenterName = openingLog?.commenterName ?? null;

  let accessToken: string;
  try {
    accessToken = decryptToken(automation.instagramAccount.accessToken);
  } catch {
    return;
  }

  // Follow-gate: before revealing the link, verify the user follows. On a
  // `followcheck:` tap a non-follower gets the prompt again (no quota spent);
  // on a read fallback a non-follower is silently skipped — the gate must not
  // be bypassable by just reading the DM and waiting. Following, or
  // unverifiable (null), falls through and delivers the link — fail-open so a
  // real follower is never trapped.
  if ((isFollowCheck || fallback) && automation.requireFollow) {
    const follows = await getUserFollowStatus(accessToken, userId);
    if (follows === false) {
      if (fallback) return;
      const promptText = renderMessageWithoutLink({
        message: FOLLOW_RECHECK_MESSAGE,
        commenterName,
      });
      try {
        await sendDirectMessageWithButton(
          accessToken,
          automation.instagramAccount.instagramId,
          userId,
          promptText,
          automation.followPromptButtonLabel || DEFAULT_FOLLOW_BUTTON,
          `followcheck:${automation.id}`
        );
      } catch (error) {
        console.log(
          "[DM Worker] Failed to re-send follow prompt:",
          formatError(error)
        );
      }
      return;
    }
  }

  const usage = await reserveWorkspaceDMSend(automation.workspaceId);
  if (!usage.allowed) {
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "SKIPPED_PLAN_LIMIT",
        errorMessage: `Monthly DM limit reached (${usage.limit})`,
      },
      update: { status: "SKIPPED_PLAN_LIMIT" },
    });
    return;
  }

  try {
    if (automation.trackedLinks.length > 0) {
      // Try button template first; if Meta rejects it, fall back to inline links.
      const bodyText =
        renderMessageWithoutLink({
          message: automation.dmMessage,
          commenterName,
        }) || "Here's your link:";
      const buttons = buildLinkButtons(
        automation.trackedLinks,
        automation.linkButtonLabel
      );

      try {
        await sendDirectMessageWithLinkButton(
          accessToken,
          automation.instagramAccount.instagramId,
          userId,
          bodyText,
          buttons
        );
      } catch (buttonError) {
        // Button template rejected; send as text with inline links instead.
        console.log(
          "[DM Worker] Button template rejected in postback, falling back to inline link:",
          formatError(buttonError)
        );
        const fallbackMessage = buildInlineLinkFallback(
          automation.dmMessage,
          commenterName,
          automation.trackedLinks,
          bodyText
        );
        await sendDirectMessage(
          accessToken,
          automation.instagramAccount.instagramId,
          userId,
          fallbackMessage
        );
      }
    } else {
      const revealMessage = renderMessageWithTracking({
        message: automation.dmMessage,
        commenterName,
        trackedLinks: automation.trackedLinks,
      });
      await sendDirectMessage(
        accessToken,
        automation.instagramAccount.instagramId,
        userId,
        revealMessage
      );
    }
    // Optional appreciation follow-up: once the link has been delivered on a
    // confirmed follow, send a short thank-you. Best-effort — a failure here
    // must not flip the reveal (already sent) to a failed state.
    if (automation.followUpEnabled && automation.followUpMessage?.trim()) {
      try {
        await sendDirectMessage(
          accessToken,
          automation.instagramAccount.instagramId,
          userId,
          renderMessageWithoutLink({
            message: automation.followUpMessage,
            commenterName,
          })
        );
      } catch (followUpError) {
        console.log(
          "[DM Worker] Failed to send follow-up message:",
          formatError(followUpError)
        );
      }
    }
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "SENT",
        dmSentAt: new Date(),
      },
      update: { status: "SENT", dmSentAt: new Date(), errorMessage: null },
    });
  } catch (error) {
    await releaseWorkspaceDMReservation(automation.workspaceId, usage.periodStart);
    await prisma.dmLog.upsert({
      where: {
        automationId_commentId: { automationId: automation.id, commentId: dedupeId },
      },
      create: {
        workspaceId: automation.workspaceId,
        automationId: automation.id,
        instagramAccountId: automation.instagramAccountId,
        commenterId: userId,
        commenterName,
        commentText: "(button tap)",
        commentId: dedupeId,
        status: "FAILED",
        errorMessage: formatError(error),
      },
      update: { status: "FAILED", errorMessage: formatError(error) },
    });
    throw error;
  }
}

async function processJob(
  job: Job<DmQueueJob>,
  token?: string
): Promise<void> {
  if (job.name === POSTBACK_JOB_NAME) {
    return processPostback(job as Job<ProcessPostbackJob>);
  }
  return processComment(job as Job<ProcessCommentJob>, token);
}

async function recordWorkerFailure(
  job: Job<DmQueueJob> | undefined,
  error: Error
) {
  try {
    const instagramAccountId = job?.data.instagramAccountId;
    const commentId =
      job && "commentId" in job.data ? job.data.commentId : null;
    const account = instagramAccountId
      ? await prisma.instagramAccount.findUnique({
          where: { instagramId: instagramAccountId },
          select: { workspaceId: true },
        })
      : null;

    await prisma.operationalEvent.create({
      data: {
        workspaceId: account?.workspaceId ?? null,
        source: "WORKER",
        level: "ERROR",
        message: `DM worker job ${job?.id ?? "unknown"} failed: ${error.message}`,
        payload: {
          jobId: job?.id ?? null,
          attemptsMade: job?.attemptsMade ?? null,
          instagramAccountId: instagramAccountId ?? null,
          commentId,
        },
      },
    });

    await recordWorkerAlert({
      level: "error",
      message: error.message,
      jobId: job?.id,
      instagramAccountId,
      commentId: commentId ?? undefined,
    });
  } catch (recordError) {
    console.error(
      "[DM Worker] Failed to record worker failure:",
      formatError(recordError)
    );
  }
}

export function createDMWorker(): Worker<DmQueueJob> {
  const worker = new Worker<DmQueueJob>(
    "dm-processing",
    processJob,
    {
      connection: getRedisConnection(),
      concurrency: 5,
      settings: {
        backoffStrategy: (attemptsMade: number) =>
          BACKOFF_DELAYS[Math.min(attemptsMade - 1, BACKOFF_DELAYS.length - 1)],
      },
    }
  );

  worker.on("completed", (job) => {
    console.log(`[DM Worker] Job ${job.id} completed`);
  });

  worker.on("failed", (job, err) => {
    console.error(
      `[DM Worker] Job ${job?.id} failed (attempt ${job?.attemptsMade}):`,
      err.message
    );
    void recordWorkerFailure(job, err);
  });

  worker.on("error", (err) => {
    console.error("[DM Worker] Worker error:", err.message);
    void prisma.operationalEvent
      .create({
        data: {
          source: "WORKER",
          level: "ERROR",
          message: `DM worker process error: ${err.message}`,
          payload: { name: err.name },
        },
      })
      .catch((recordError) => {
        console.error(
          "[DM Worker] Failed to record worker process error:",
          formatError(recordError)
        );
      });
  });

  return worker;
}

