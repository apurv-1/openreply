/**
 * The DM job handlers: one Instagram comment, or one tap on an opening DM's
 * button. lib/queue/runner.ts calls processDmJob for each queue message and
 * handles retries, so these functions only throw to ask for another try.
 */

import { enqueueDm } from "./client";
import type { DmQueueJob, ProcessCommentJob, ProcessPostbackJob } from "./types";
import { prisma } from "@/lib/db/client";
import { stringList } from "@/lib/db/json";
import {
  MetaApiError,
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
import { reserveDMSlot } from "@/lib/utils/rate-limiter";
import {
  releaseWorkspaceDMReservation,
  reserveWorkspaceDMSend,
} from "@/lib/billing/usage";
import { ContinueLater, hasBudgetFor } from "@/lib/cloudflare/budget";
import { LockUnavailableError } from "@/lib/cloudflare/coordinator";
import { hasMarker, markSending, sendOnce, UNKNOWN_OUTCOME } from "./send-once";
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

/**
 * One run of a DM job. `attemptsMade` counts the failed tries before this one,
 * as BullMQ's job.attemptsMade did, so DmLog.attempts keeps its meaning.
 */
export interface DmJobRun<Data> {
  id: string;
  data: Data;
  attemptsMade: number;
}

// Subrequests one campaign can need for one comment: the log rows, the reply
// rotation lock, the usage counter, the rate limiter, the follow check and up
// to two sends. A comment that matches several campaigns stops before a
// campaign that might not fit and continues in a new invocation; campaigns
// already handled are skipped there by their DmLog rows.
const SUBREQUESTS_PER_CAMPAIGN = 25;
// What must be left before the public reply: the rotation lock (which may
// poll), its three queries, the send marker, the send and the log update.
const SUBREQUESTS_FOR_PUBLIC_REPLY = 16;
// What must be left before the DM: the usage counter, the rate limiter, the
// follow check, up to two sends, the log update, and undoing the usage
// counter after a failure.
const SUBREQUESTS_FOR_DM = 10;
// What must be left before a written public reply: the send marker, the send
// and the log update.
const SUBREQUESTS_FOR_WRITTEN_REPLY = 4;
// What must be left before a reveal after a button tap: the usage counter, the
// send marker, up to two sends, the follow-up marker and send, and the log row.
const SUBREQUESTS_FOR_REVEAL = 12;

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

async function processComment(job: DmJobRun<ProcessCommentJob>): Promise<void> {
  const {
    instagramAccountId,
    commentId,
    commentText,
    commenterId,
    commenterName,
    mediaId,
  } = job.data;
  const requeueAttempt = job.data.requeueAttempt ?? 0;
  // Whether any campaign took this comment as a trigger for a DM.
  let triggered = false;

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

  let handledOne = false;
  for (const row of automations) {
    const automation = asInstagramCampaign(row);
    if (!automation) continue;
    if (handledOne && !hasBudgetFor(SUBREQUESTS_PER_CAMPAIGN)) {
      throw new ContinueLater(`comment ${commentId} matched more campaigns`);
    }

    // "Any word" campaigns fire on every comment; otherwise require a keyword hit.
    const matchResult = automation.matchAnyWord
      ? { matched: true, matchedKeyword: null }
      : matchKeywords(
          commentText,
          stringList(automation.keywords),
          automation.wholeWordMatch
        );

    if (!matchResult.matched) {
      continue;
    }
    triggered = true;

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
    // From here this campaign spends real subrequests.
    handledOne = true;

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

    // Public reply leg — decoupled from the DM and posted first so a DM failure
    // (e.g. a non-follower whose messaging is restricted) never suppresses it.
    // Idempotent across retries via publicReplySentAt.
    const configuredReplies = stringList(automation.publicReplyMessages);
    const replyPool =
      configuredReplies.length > 0
        ? configuredReplies
        : automation.publicReplyMessage
          ? [automation.publicReplyMessage]
          : [];
    if (
      automation.publicReplyEnabled &&
      replyPool.length > 0 &&
      !existingLog?.publicReplySentAt
    ) {
      // The lock behind the rotation can poll a few times, and the send
      // must not be the call that runs out of subrequests.
      if (!hasBudgetFor(SUBREQUESTS_FOR_PUBLIC_REPLY)) {
        throw new ContinueLater(`public reply for comment ${commentId}`);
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
        const outcome = await sendOnce(
          instagramAccountId,
          `public-reply:${automation.id}:${commentId}`,
          () => sendCommentReply(accessToken, commentId, publicReply)
        );
        await prisma.dmLog.update({
          where: {
            automationId_commentId: { automationId: automation.id, commentId },
          },
          // An earlier attempt whose outcome is unknown counts as sent, so
          // the reply is never posted twice.
          data: {
            publicReplySentAt: new Date(),
            publicReplyError: outcome.sent ? null : UNKNOWN_OUTCOME,
          },
        });
      } catch (error) {
        // These mean "try the whole job again", not "the reply failed".
        if (error instanceof ContinueLater || error instanceof LockUnavailableError) {
          throw error;
        }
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
    }

    // DM already sent on an earlier pass; the public reply retry above was all
    // this run needed. Don't re-send the DM.
    if (!needsDm) continue;

    // Checked before the usage counter is taken, so stopping here leaves
    // nothing to undo.
    if (!hasBudgetFor(SUBREQUESTS_FOR_DM)) {
      throw new ContinueLater(`DM for comment ${commentId}`);
    }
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

    let rateLimit;
    try {
      rateLimit = await reserveDMSlot(instagramAccountId, requeueAttempt);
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

    if (!rateLimit.allowed) {
      await releaseWorkspaceDMReservation(
        automation.workspaceId,
        usage.periodStart
      );

      if (rateLimit.shouldSkip) {
        await prisma.dmLog.update({
          where: {
            automationId_commentId: {
              automationId: automation.id,
              commentId,
            },
          },
          data: {
            status: "SKIPPED_RATE_LIMIT",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Hourly Instagram DM rate limit reached",
          },
        });
        continue;
      }

      if (rateLimit.shouldRequeue) {
        await prisma.dmLog.update({
          where: {
            automationId_commentId: {
              automationId: automation.id,
              commentId,
            },
          },
          data: {
            status: "PENDING",
            matchedKeyword: matchResult.matchedKeyword,
            errorMessage: "Hourly rate limit hit; retry scheduled",
          },
        });

        await enqueueDm(
          {
            name: "process-comment",
            data: { ...job.data, requeueAttempt: requeueAttempt + 1 },
          },
          {
            id: `comment_${instagramAccountId}_${commentId}_retry_${requeueAttempt + 1}`,
            delayMs: rateLimit.requeueDelayMs,
          }
        );
        continue;
      }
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
      // Instagram takes one private reply per comment, so a second send
      // fails rather than duplicating; the marker also lets a run killed
      // after the send record it as sent instead of as a failure.
      const dm = await sendOnce(
        instagramAccountId,
        `private-reply:${automation.id}:${commentId}`,
        async () => {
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
              // Only a rejection from Instagram means the button DM did not go
              // out. A timeout or network error may have delivered it, and the
              // inline fallback would then be a second DM.
              if (!(buttonError instanceof MetaApiError)) throw buttonError;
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
        }
      );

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
          errorMessage: dm.sent ? null : UNKNOWN_OUTCOME,
        },
      });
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
  }

  // No trigger word, so no DM: the post's own campaign may still answer it in
  // public. Only the campaign bound to this post answers, so an any-post
  // campaign never adds a second reply, and only top-level comments, so the
  // writer never ends up talking to someone inside one thread.
  if (triggered || job.data.parentId) return;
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
    if (!hasBudgetFor(SUBREQUESTS_FOR_WRITTEN_REPLY)) {
      throw new ContinueLater(`written reply for comment ${commentId}`);
    }
    const replyText = text;
    const outcome = await sendOnce(
      data.instagramAccountId,
      `written-reply:${campaign.id}:${commentId}`,
      () => sendCommentReply(accessToken, commentId, replyText)
    );
    await prisma.instagramReplyLog.update({
      where,
      // An earlier attempt whose outcome is unknown is not repeated.
      data: outcome.sent
        ? { status: "SENT", replyId: outcome.value.id, attempts: attempt, error: null }
        : { status: "FAILED", attempts: attempt, error: UNKNOWN_OUTCOME },
    });
  } catch (error) {
    if (error instanceof ContinueLater) throw error;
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
async function processPostback(job: DmJobRun<ProcessPostbackJob>): Promise<void> {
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

  // Every tap and the read fallback share this marker. A tap sets it and
  // sends regardless, since taps re-send on purpose. The fallback sends only
  // when no tap or earlier fallback has, even one whose run was killed before
  // it could write the DM log.
  const revealMarker = `reveal-any:${automationId}:${userId}`;
  if (fallback && (await hasMarker(instagramAccountId, revealMarker))) return;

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
        await sendOnce(instagramAccountId, `follow-prompt:${job.id}`, () =>
          sendDirectMessageWithButton(
            accessToken,
            automation.instagramAccount.instagramId,
            userId,
            promptText,
            automation.followPromptButtonLabel || DEFAULT_FOLLOW_BUTTON,
            `followcheck:${automation.id}`
          )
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

  // Checked before the usage counter is taken, so stopping here leaves
  // nothing to undo.
  if (!hasBudgetFor(SUBREQUESTS_FOR_REVEAL)) {
    throw new ContinueLater(`reveal for ${userId}`);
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
    // A tap's job id marks the reveal, so a run killed after the send does
    // not DM the same person twice (lib/queue/send-once.ts).
    if (!fallback) await markSending(instagramAccountId, revealMarker);
    const reveal = await sendOnce(
      instagramAccountId,
      fallback ? revealMarker : `reveal:${job.id}`,
      async () => {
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
            // Only a rejection from Instagram means the button DM did not go
            // out. A timeout or network error may have delivered it, and the
            // inline fallback would then be a second DM.
            if (!(buttonError instanceof MetaApiError)) throw buttonError;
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
      }
    );
    // Optional appreciation follow-up: once the link has been delivered on a
    // confirmed follow, send a short thank-you. Best-effort — a failure here
    // must not flip the reveal (already sent) to a failed state.
    if (automation.followUpEnabled && automation.followUpMessage?.trim()) {
      try {
        const followUpMessage = automation.followUpMessage;
        await sendOnce(instagramAccountId, `follow-up:${job.id}`, () =>
          sendDirectMessage(
            accessToken,
            automation.instagramAccount.instagramId,
            userId,
            renderMessageWithoutLink({ message: followUpMessage, commenterName })
          )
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
        errorMessage: reveal.sent ? null : UNKNOWN_OUTCOME,
      },
      // An unknown earlier attempt also counts as SENT, so a read fallback
      // does not send the reveal again.
      update: {
        status: "SENT",
        dmSentAt: new Date(),
        errorMessage: reveal.sent ? null : UNKNOWN_OUTCOME,
      },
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

export async function processDmJob(
  id: string,
  job: DmQueueJob,
  attemptsMade: number
): Promise<void> {
  if (job.name === "process-postback") {
    return processPostback({ id, data: job.data, attemptsMade });
  }
  return processComment({ id, data: job.data, attemptsMade });
}

/** Records a job that failed for good, so it shows on the diagnostics page. */
export async function recordDmJobFailure(
  id: string,
  job: DmQueueJob,
  attemptsMade: number,
  error: Error
): Promise<void> {
  try {
    const instagramAccountId = job.data.instagramAccountId;
    const commentId = job.name === "process-comment" ? job.data.commentId : null;
    const account = await prisma.instagramAccount.findUnique({
      where: { instagramId: instagramAccountId },
      select: { workspaceId: true },
    });

    await prisma.operationalEvent.create({
      data: {
        workspaceId: account?.workspaceId ?? null,
        source: "WORKER",
        level: "ERROR",
        message: `DM worker job ${id} failed: ${error.message}`,
        payload: { jobId: id, attemptsMade, instagramAccountId, commentId },
      },
    });
  } catch (recordError) {
    console.error(
      "[DM Worker] Failed to record worker failure:",
      formatError(recordError)
    );
  }
}
