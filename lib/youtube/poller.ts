/**
 * YouTube reply campaigns.
 *
 * YouTube has no DMs and no comment webhooks, so the worker polls each active
 * YouTube campaign's video and replies publicly to the comments that match.
 *
 * Each sweep:
 *   1. lists the video's newest comments back to the campaign's cursor,
 *   2. walks them oldest first, skipping the channel's own comments, comments
 *      that do not match, and comments that already have a reply,
 *   3. replies with a reply written for that comment when the campaign has a
 *      replyContext (lib/replies/writer.ts), which may also decide to leave the
 *      comment alone, or else with the campaign's least-used text
 *      (lib/campaigns/reply-rotation.ts),
 *   4. moves the cursor past every comment that needs no more work.
 *
 * Quota is the main constraint. Every call is reserved against a daily cap in
 * Redis first (lib/youtube/quota.ts), a sweep sends at most
 * YOUTUBE_MAX_REPLIES_PER_SWEEP replies, and older campaigns are polled less
 * often. When a sweep stops early, the cursor stays before the first comment
 * it did not handle, so the next sweep returns to it.
 *
 * Templated replies on every comment can be held by YouTube's spam filters.
 * Rotation, the per-sweep cap and the cadence keep the pattern varied and
 * slow, and failures show on the campaign page as lastReplyError.
 */

import type {
  Automation,
  YouTubeChannel,
} from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";
import { getRedisConnection } from "@/lib/queue/client";
import { decryptToken } from "@/lib/meta/oauth";
import { matchKeywords } from "@/lib/utils/keyword-matcher";
import { renderMessageWithoutLink } from "@/lib/tracking/message";
import { reserveYouTubeReply } from "@/lib/campaigns/reply-rotation";
import { writeReply } from "@/lib/replies/writer";
import { firstInWindow } from "@/lib/ops/first-in-window";
import { refreshAccessToken, YouTubeAuthError } from "./oauth";
import {
  insertReply,
  listCommentThreads,
  listReplies,
  LIST_COST,
  REPLY_COST,
  YouTubeApiError,
  type YouTubeComment,
  type YouTubeCommentThread,
} from "./client";
import {
  dailyQuotaCap,
  exhaustDay,
  firstCapOfDay,
  reserveUnits,
} from "./quota";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// Pages of 50 comments listed per campaign per sweep, newest first.
const MAX_PAGES = 4;
// Pages of 100 replies read when checking whether an earlier reply went out.
const MAX_REPLY_PAGES = 5;
// A reply that fails this many times is not tried again.
export const MAX_ATTEMPTS = 3;
// A new campaign also covers comments made shortly before it was created.
const LOOKBACK_HOURS = Number(process.env.COMMENT_POLL_LOOKBACK_HOURS ?? 72);
// Cursor and last-poll keys outlive the slowest cadence many times over.
const STATE_TTL_SECONDS = 30 * 24 * 60 * 60;
// Sweeps run on a fixed interval and take a moment, so a campaign polled at
// the previous sweep counts as due a little early instead of one sweep late.
const DUE_SLACK_MS = MINUTE_MS;
// Refresh an access token this long before Google says it expires.
const TOKEN_EXPIRY_MARGIN_MS = MINUTE_MS;
// A campaign whose sweep only reports errors, such as a deleted video, writes
// at most one event per this window.
const ERROR_EVENT_WINDOW_SECONDS = 60 * 60;

function maxRepliesPerSweep(): number {
  const value = Number(process.env.YOUTUBE_MAX_REPLIES_PER_SWEEP);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 20;
}

/**
 * How often a campaign is polled, by age: hourly for 30 days, then every 6
 * hours. YouTube replies are public replies only, and the links live in the
 * video description, so a reply an hour late loses nothing.
 */
export function pollEveryMs(ageMs: number): number {
  if (ageMs < 30 * DAY_MS) return HOUR_MS;
  return 6 * HOUR_MS;
}

export function isDue(
  lastPollMs: number | null,
  ageMs: number,
  nowMs: number
): boolean {
  if (lastPollMs === null || !Number.isFinite(lastPollMs)) return true;
  return nowMs - lastPollMs + DUE_SLACK_MS >= pollEveryMs(ageMs);
}

function publishedMs(thread: YouTubeCommentThread): number {
  return Date.parse(thread.snippet.topLevelComment.snippet.publishedAt);
}

type Campaign = Automation & { youtubeChannel: YouTubeChannel | null };

type Sweep = {
  now: Date;
  replies: number;
  maxReplies: number;
  /** Why the sweep stopped early, or null while it can go on. */
  stopped: null | "sweep_cap" | "quota_cap" | "quota_exceeded";
};

type CampaignStat = {
  campaign: string;
  examined: number;
  matched: number;
  replied: number;
  skipped: number;
  failed: number;
  recovered: number;
  warnings: string[];
  errors: string[];
};

export type YouTubeSweepSummary = {
  campaigns: number;
  polled: number;
  replied: number;
  failed: number;
  stopped: Sweep["stopped"];
};

// Access tokens live about an hour, so they are reused across sweeps.
const accessTokens = new Map<string, { token: string; expiresAt: number }>();

/** For tests. */
export function clearAccessTokenCache(): void {
  accessTokens.clear();
}

/**
 * Returns an access token for the channel, or null when there is none. When
 * Google rejects the refresh token, tokenError is set on the channel and one
 * event is logged; the campaigns wait until the channel is connected again.
 */
async function getAccessToken(channel: YouTubeChannel): Promise<string | null> {
  const cached = accessTokens.get(channel.id);
  if (cached && cached.expiresAt - TOKEN_EXPIRY_MARGIN_MS > Date.now()) {
    return cached.token;
  }

  try {
    const { accessToken, expiresIn } = await refreshAccessToken(
      decryptToken(channel.refreshToken)
    );
    accessTokens.set(channel.id, {
      token: accessToken,
      expiresAt: Date.now() + expiresIn * 1000,
    });
    return accessToken;
  } catch (error) {
    accessTokens.delete(channel.id);
    const message = error instanceof Error ? error.message : "Unknown error";
    if (error instanceof YouTubeAuthError && error.isInvalidGrant) {
      // Only the first failure changes the row, so the event is written once.
      const { count } = await prisma.youTubeChannel.updateMany({
        where: { id: channel.id, tokenError: null },
        data: { tokenError: message },
      });
      if (count > 0) {
        await prisma.operationalEvent
          .create({
            data: {
              workspaceId: channel.workspaceId,
              source: "TOKEN_REFRESH",
              level: "ERROR",
              message: `YouTube channel "${channel.title}" needs to be connected again; replies are paused until then`,
              payload: { channelId: channel.channelId, reason: message },
            },
          })
          .catch(() => {});
      }
    } else {
      console.error("[YouTube] Token refresh failed:", message);
    }
    return null;
  }
}

/**
 * A 401 means Google no longer accepts the cached access token, for example
 * after the owner revoked access and connected again. The next call refreshes it.
 */
function forgetTokenOnAuthError(channel: YouTubeChannel, error: unknown): void {
  if (error instanceof YouTubeApiError && error.status === 401) {
    accessTokens.delete(channel.id);
  }
}

async function logQuotaStop(sweep: Sweep, message: string): Promise<void> {
  if (!(await firstCapOfDay(sweep.now))) return;
  await prisma.operationalEvent
    .create({ data: { source: "WORKER", level: "WARNING", message } })
    .catch(() => {});
}

/** Reserves quota for one call. On false the sweep has been stopped. */
async function spend(units: number, sweep: Sweep): Promise<boolean> {
  if (await reserveUnits(units, sweep.now)) return true;
  sweep.stopped = "quota_cap";
  await logQuotaStop(
    sweep,
    `YouTube daily quota cap (${dailyQuotaCap()} units) reached; replies resume after midnight Pacific`
  );
  return false;
}

async function onQuotaExceeded(sweep: Sweep): Promise<void> {
  sweep.stopped = "quota_exceeded";
  await exhaustDay(sweep.now);
  await logQuotaStop(
    sweep,
    "YouTube answered quotaExceeded, so the Google project's daily quota is spent; replies resume after midnight Pacific"
  );
}

type Outcome = "done" | "retry" | "stop";

/**
 * Whether the channel has already replied to this comment. Returns null when
 * the sweep was stopped for quota while checking.
 *
 * The thread carries at most five replies. A reply that timed out, or whose
 * result was never recorded, may still have been posted, so for a comment this
 * campaign already tried to answer, the full reply list is read before another
 * reply is sent.
 */
async function channelHasReplied(
  channel: YouTubeChannel,
  accessToken: string,
  thread: YouTubeCommentThread,
  triedBefore: boolean,
  sweep: Sweep
): Promise<boolean | null> {
  const byChannel = (reply: YouTubeComment) =>
    reply.snippet.authorChannelId?.value === channel.channelId;
  const inline = thread.replies?.comments ?? [];
  if (inline.some(byChannel)) return true;
  if (!triedBefore || (thread.snippet.totalReplyCount ?? 0) <= inline.length) {
    return false;
  }

  const parentId = thread.snippet.topLevelComment.id;
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_REPLY_PAGES; page += 1) {
    if (!(await spend(LIST_COST, sweep))) return null;
    let result: Awaited<ReturnType<typeof listReplies>>;
    try {
      result = await listReplies(accessToken, parentId, pageToken);
    } catch (error) {
      if (error instanceof YouTubeApiError && error.isQuotaExceeded) {
        await onQuotaExceeded(sweep);
        return null;
      }
      throw error;
    }
    if (result.items.some(byChannel)) return true;
    if (!result.nextPageToken) return false;
    pageToken = result.nextPageToken;
  }
  // Over 500 replies under one comment; treat the reply as not sent.
  return false;
}

/** Handles one top-level comment. "retry" means a later sweep should try it again. */
async function handleThread(
  campaign: Campaign,
  channel: YouTubeChannel,
  accessToken: string,
  thread: YouTubeCommentThread,
  sweep: Sweep,
  stat: CampaignStat
): Promise<Outcome> {
  const comment = thread.snippet.topLevelComment;
  const authorChannelId = comment.snippet.authorChannelId?.value ?? null;
  // The channel's own comments, such as the publisher's pinned question.
  if (authorChannelId === channel.channelId) return "done";

  const text = comment.snippet.textDisplay ?? comment.snippet.textOriginal ?? "";
  let matchedKeyword: string | null = null;
  if (!campaign.matchAnyWord) {
    const match = matchKeywords(text, campaign.keywords, campaign.wholeWordMatch);
    if (!match.matched) return "done";
    matchedKeyword = match.matchedKeyword;
  }
  stat.matched += 1;

  const log = await prisma.youTubeReplyLog.findUnique({
    where: {
      automationId_commentId: {
        automationId: campaign.id,
        commentId: comment.id,
      },
    },
    select: { id: true, status: true, attempts: true },
  });

  if (log?.status === "SENT" || log?.status === "SKIPPED") return "done";
  const givenUp = log?.status === "FAILED" && log.attempts >= MAX_ATTEMPTS;

  const replied = await channelHasReplied(
    channel,
    accessToken,
    thread,
    log !== null && !givenUp,
    sweep
  );
  if (replied === null) return "stop";
  if (replied) {
    // The reply went out but recording it did not, or the request timed out
    // after Google accepted it. Record it as sent now.
    if (log) {
      await prisma.youTubeReplyLog.update({
        where: { id: log.id },
        data: { status: "SENT", error: null },
      });
      stat.recovered += 1;
    }
    return "done";
  }
  if (givenUp) return "done";

  if (sweep.replies >= sweep.maxReplies) {
    sweep.stopped = "sweep_cap";
    return "stop";
  }

  // A comment with a log row already has its text; a retry posts that again.
  let written: string | undefined;
  if (campaign.replyContext && !log) {
    let decision: Awaited<ReturnType<typeof writeReply>>;
    try {
      decision = await writeReply({
        platform: "youtube",
        context: campaign.replyContext,
        comment: text,
        authorName: comment.snippet.authorDisplayName ?? null,
      });
    } catch (error) {
      // No reply is better than a canned one. The cursor stays before this
      // comment, so the next sweep asks again.
      stat.errors.push(error instanceof Error ? error.message : "Unknown error");
      return "stop";
    }
    if (decision.action === "skip") {
      await prisma.youTubeReplyLog.create({
        data: {
          automationId: campaign.id,
          commentId: comment.id,
          authorChannelId,
          authorName: comment.snippet.authorDisplayName ?? null,
          commentText: text,
          matchedKeyword,
          replyText: decision.reason,
          status: "SKIPPED",
        },
      });
      stat.skipped += 1;
      return "done";
    }
    written = decision.text;
  }

  if (!(await spend(REPLY_COST, sweep))) return "stop";

  const { logId, replyText } = await reserveYouTubeReply({
    automationId: campaign.id,
    comment: {
      commentId: comment.id,
      authorChannelId,
      authorName: comment.snippet.authorDisplayName ?? null,
      text,
    },
    matchedKeyword,
    text: written,
    replies: campaign.publicReplyMessages,
  });

  const attempts = (log?.attempts ?? 0) + 1;
  sweep.replies += 1;
  try {
    const replyId = await insertReply(
      accessToken,
      comment.id,
      renderMessageWithoutLink({
        message: replyText,
        commenterName: comment.snippet.authorDisplayName,
      })
    );
    await prisma.youTubeReplyLog.update({
      where: { id: logId },
      data: { status: "SENT", replyId, attempts, error: null },
    });
    stat.replied += 1;
    return "done";
  } catch (error) {
    if (error instanceof YouTubeApiError && error.isQuotaExceeded) {
      // Nothing was posted. The row stays PENDING with its text, and the next
      // sweep after the quota resets sends that same text.
      await onQuotaExceeded(sweep);
      return "stop";
    }
    forgetTokenOnAuthError(channel, error);
    // A request that cannot succeed (a deleted comment, comments turned off)
    // is not retried.
    const permanent = error instanceof YouTubeApiError && error.isPermanent;
    const recordedAttempts = permanent ? Math.max(attempts, MAX_ATTEMPTS) : attempts;
    const message = error instanceof Error ? error.message : "Unknown error";
    await prisma.youTubeReplyLog.update({
      where: { id: logId },
      data: { status: "FAILED", error: message.slice(0, 500), attempts: recordedAttempts },
    });
    stat.failed += 1;
    stat.errors.push(message);
    return recordedAttempts >= MAX_ATTEMPTS ? "done" : "retry";
  }
}

async function sweepCampaign(
  campaign: Campaign,
  channel: YouTubeChannel,
  videoId: string,
  accessToken: string,
  sweep: Sweep,
  stat: CampaignStat
): Promise<void> {
  const redis = getRedisConnection();
  const cursorKey = `yt:cursor:${campaign.id}`;
  const stored = await redis.get(cursorKey);
  const storedMs = stored ? Date.parse(stored) : NaN;
  const cursorMs = Number.isFinite(storedMs)
    ? storedMs
    : campaign.createdAt.getTime() - LOOKBACK_HOURS * HOUR_MS;

  // List newest first until a page reaches back to the cursor.
  const threads: YouTubeCommentThread[] = [];
  let pageToken: string | undefined;
  let reachedCursor = false;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (!(await spend(LIST_COST, sweep))) return;
    let result: Awaited<ReturnType<typeof listCommentThreads>>;
    try {
      result = await listCommentThreads(accessToken, videoId, pageToken);
    } catch (error) {
      if (error instanceof YouTubeApiError && error.isQuotaExceeded) {
        await onQuotaExceeded(sweep);
        return;
      }
      throw error;
    }
    threads.push(...result.items);
    const oldest = result.items.at(-1);
    if (!result.nextPageToken || !oldest || publishedMs(oldest) <= cursorMs) {
      reachedCursor = true;
      break;
    }
    pageToken = result.nextPageToken;
  }
  if (!reachedCursor) {
    stat.warnings.push(
      `Listed ${threads.length} comments without reaching the last poll; older comments since then were not examined`
    );
  }

  // The comment at the cursor itself is examined again, so a comment that
  // shares its timestamp is never skipped. Handled ones are cheap to skip.
  const todo = threads
    .filter((thread) => publishedMs(thread) >= cursorMs)
    .sort((a, b) => publishedMs(a) - publishedMs(b));
  stat.examined = todo.length;

  let nextCursorMs = cursorMs;
  // Once a comment needs another try, the cursor stays before it.
  let held = false;
  try {
    for (const thread of todo) {
      const outcome = await handleThread(
        campaign,
        channel,
        accessToken,
        thread,
        sweep,
        stat
      );
      if (outcome === "stop") break;
      if (outcome === "retry") held = true;
      if (!held) nextCursorMs = publishedMs(thread);
    }
  } finally {
    if (nextCursorMs !== cursorMs) {
      await redis.set(
        cursorKey,
        new Date(nextCursorMs).toISOString(),
        "EX",
        STATE_TTL_SECONDS
      );
    }
  }
}

async function recordSweep(campaign: Campaign, stat: CampaignStat): Promise<void> {
  const onlyErrors =
    stat.replied === 0 &&
    stat.skipped === 0 &&
    stat.failed === 0 &&
    stat.warnings.length === 0;
  if (onlyErrors && stat.errors.length === 0) return;
  // An error that repeats every sweep, such as a deleted video or comments
  // turned off, would otherwise write an event every few minutes.
  if (
    onlyErrors &&
    !(await firstInWindow(`yt:sweep-error:${campaign.id}`, ERROR_EVENT_WINDOW_SECONDS))
  ) {
    return;
  }
  await prisma.operationalEvent
    .create({
      data: {
        workspaceId: campaign.workspaceId,
        source: "WORKER",
        level:
          stat.errors.length > 0 || stat.warnings.length > 0 ? "WARNING" : "INFO",
        message: `YouTube sweep "${stat.campaign}": ${stat.replied} replied, ${stat.skipped} skipped, ${stat.failed} failed, ${stat.matched} matched of ${stat.examined} examined`,
        payload: { ...stat },
      },
    })
    .catch(() => {});
}

/** One pass over every active YouTube campaign. Runs in the worker. */
export async function pollYouTubeCampaigns(
  now: Date = new Date()
): Promise<YouTubeSweepSummary> {
  const campaigns = await prisma.automation.findMany({
    where: { platform: "YOUTUBE", isActive: true, postId: { not: null } },
    include: { youtubeChannel: true },
    orderBy: { createdAt: "desc" },
  });

  const redis = getRedisConnection();
  const sweep: Sweep = {
    now,
    replies: 0,
    maxReplies: maxRepliesPerSweep(),
    stopped: null,
  };
  const summary: YouTubeSweepSummary = {
    campaigns: campaigns.length,
    polled: 0,
    replied: 0,
    failed: 0,
    stopped: null,
  };

  const due: { campaign: Campaign; lastVisit: number }[] = [];
  for (const campaign of campaigns) {
    const channel = campaign.youtubeChannel;
    if (!channel || !campaign.postId || channel.tokenError) continue;
    if (campaign.publicReplyMessages.length === 0 && !campaign.replyContext) continue;
    const lastPoll = await redis.get(`yt:lastpoll:${campaign.id}`);
    const ageMs = now.getTime() - campaign.createdAt.getTime();
    if (!isDue(lastPoll ? Number(lastPoll) : null, ageMs, now.getTime())) continue;
    const lastVisit = Number(await redis.get(`yt:lastvisit:${campaign.id}`)) || 0;
    due.push({ campaign, lastVisit });
  }
  // Least recently visited first. A busy video that ends a sweep at the reply
  // cap stays due, and without this order it would come first in every sweep
  // and keep older campaigns from being polled. The sort is stable, so
  // campaigns never visited keep the newest-first order.
  due.sort((a, b) => a.lastVisit - b.lastVisit);

  // Channels whose token could not be refreshed in this sweep.
  const unavailable = new Set<string>();

  for (const { campaign } of due) {
    if (sweep.stopped) break;
    const channel = campaign.youtubeChannel;
    const videoId = campaign.postId;
    if (!channel || !videoId || unavailable.has(channel.id)) continue;

    const accessToken = await getAccessToken(channel);
    if (!accessToken) {
      unavailable.add(channel.id);
      continue;
    }
    await redis.set(
      `yt:lastvisit:${campaign.id}`,
      String(now.getTime()),
      "EX",
      STATE_TTL_SECONDS
    );
    const lastPollKey = `yt:lastpoll:${campaign.id}`;

    const stat: CampaignStat = {
      campaign: campaign.name,
      examined: 0,
      matched: 0,
      replied: 0,
      skipped: 0,
      failed: 0,
      recovered: 0,
      warnings: [],
      errors: [],
    };
    try {
      await sweepCampaign(campaign, channel, videoId, accessToken, sweep, stat);
    } catch (error) {
      forgetTokenOnAuthError(channel, error);
      stat.errors.push(error instanceof Error ? error.message : "Unknown error");
    }
    summary.polled += 1;
    summary.replied += stat.replied;
    summary.failed += stat.failed;

    // A campaign the sweep stopped in stays due, so the next sweep returns to it.
    if (!sweep.stopped) {
      await redis.set(lastPollKey, String(now.getTime()), "EX", STATE_TTL_SECONDS);
    }
    await recordSweep(campaign, stat);
  }

  summary.stopped = sweep.stopped;
  return summary;
}
