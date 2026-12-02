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
 * Quota is the main constraint. Every call is reserved against a daily cap
 * first (lib/youtube/quota.ts), a sweep sends at most
 * YOUTUBE_MAX_REPLIES_PER_SWEEP replies across all its campaigns, and older
 * campaigns are polled less often. When a sweep stops early, the cursor stays
 * before the first comment it did not handle, so the next sweep returns to it.
 *
 * On Cloudflare a sweep is one queue job per due campaign (lib/jobs/run.ts):
 * the hourly tick lists the due campaigns with dueYouTubeCampaigns, and each
 * campaign runs in its own invocation with sweepYouTubeCampaign. A campaign
 * that runs low on the invocation's subrequest budget saves its cursor and
 * continues in a new invocation (ContinueLater). The cursor and poll times
 * are in YouTubePollState.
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
import { stringList } from "@/lib/db/json";
import { coordinator } from "@/lib/cloudflare/coordinator";
import { ContinueLater, hasBudgetFor } from "@/lib/cloudflare/budget";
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
// The per-sweep reply counter outlives any sweep.
const SWEEP_COUNTER_TTL_MS = 6 * HOUR_MS;
// Subrequests kept back for the end of a campaign's run: the cursor and poll
// state writes, the sweep event, and the job runner's own bookkeeping.
const FINISH_RESERVE = 8;
// Subrequests one comment can take: its log row, the reply writer, the quota
// and sweep-cap reservations, the reply rotation, the reply and its log write.
const PER_COMMENT = 14;
// Each extra page of replies read when checking an earlier attempt: the quota
// reservation and the request.
const PER_REPLY_PAGE = 2;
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
  /** Shared by every campaign of one hourly sweep, for the reply cap. */
  id: string;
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

export type CampaignSweepResult = {
  /** False when the campaign was skipped: inactive, no channel or token. */
  polled: boolean;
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
 * the sweep was stopped for quota while checking, and "unknown" when the
 * invocation ran short of subrequests before the check could finish.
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
): Promise<boolean | null | "unknown"> {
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
    // Out of subrequests mid-check: the answer is unknown, so the comment is
    // held for the next sweep. A continuation would start this same check over
    // and might never get further.
    if (!hasBudgetFor(PER_REPLY_PAGE + PER_COMMENT + FINISH_RESERVE)) return "unknown";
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
    const match = matchKeywords(text, stringList(campaign.keywords), campaign.wholeWordMatch);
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
  if (replied === "unknown") {
    stat.warnings.push(
      `Comment ${comment.id} has too many replies to check in one run; held for the next sweep`
    );
    return "retry";
  }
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

  if (!(await takeSweepReplySlot(sweep))) {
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
    replies: stringList(campaign.publicReplyMessages),
  });

  const attempts = (log?.attempts ?? 0) + 1;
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

/**
 * Takes one reply from the sweep's cap, shared by all campaigns of the sweep,
 * which run as separate queue jobs. False once the cap is reached.
 */
async function takeSweepReplySlot(sweep: Sweep): Promise<boolean> {
  const result = await coordinator("yt-sweep").reserve(
    `replies:${sweep.id}`,
    1,
    maxRepliesPerSweep(),
    SWEEP_COUNTER_TTL_MS
  );
  return result.reserved;
}

async function sweepHasReplySlots(sweepId: string): Promise<boolean> {
  const used = await coordinator("yt-sweep").count(`replies:${sweepId}`);
  return used < maxRepliesPerSweep();
}

async function sweepCampaign(
  campaign: Campaign,
  channel: YouTubeChannel,
  videoId: string,
  accessToken: string,
  cursorAt: Date | null,
  sweep: Sweep,
  stat: CampaignStat
): Promise<void> {
  const cursorMs = cursorAt
    ? cursorAt.getTime()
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
      if (!hasBudgetFor(PER_COMMENT + FINISH_RESERVE)) {
        throw new ContinueLater(`YouTube campaign ${campaign.id} has more comments`);
      }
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
      await prisma.youTubePollState.upsert({
        where: { automationId: campaign.id },
        create: { automationId: campaign.id, cursorAt: new Date(nextCursorMs) },
        update: { cursorAt: new Date(nextCursorMs) },
      });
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
  // turned off, would otherwise write an event every hour.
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

function hasReplySource(campaign: Automation): boolean {
  return (
    stringList(campaign.publicReplyMessages).length > 0 || Boolean(campaign.replyContext)
  );
}

/**
 * The active YouTube campaigns that are due for a poll, least recently visited
 * first. A busy video that ends a sweep at the reply cap stays due, and
 * without this order it would come first in every sweep and keep older
 * campaigns from being polled. The sort is stable, so campaigns never visited
 * keep the newest-first order.
 */
export async function dueYouTubeCampaigns(now: Date = new Date()): Promise<string[]> {
  const campaigns = await prisma.automation.findMany({
    where: { platform: "YOUTUBE", isActive: true, postId: { not: null } },
    include: { youtubeChannel: true, youtubePollState: true },
    orderBy: { createdAt: "desc" },
  });

  const due: { id: string; lastVisit: number }[] = [];
  for (const campaign of campaigns) {
    const channel = campaign.youtubeChannel;
    if (!channel || channel.tokenError || !hasReplySource(campaign)) continue;
    const state = campaign.youtubePollState;
    const ageMs = now.getTime() - campaign.createdAt.getTime();
    const lastPoll = state?.lastPollAt?.getTime() ?? null;
    if (!isDue(lastPoll, ageMs, now.getTime())) continue;
    due.push({ id: campaign.id, lastVisit: state?.lastVisitAt?.getTime() ?? 0 });
  }
  due.sort((a, b) => a.lastVisit - b.lastVisit);
  return due.map((entry) => entry.id);
}

/**
 * Polls one campaign as part of sweep `sweepId`. `now` is the sweep's start,
 * shared by all its campaigns, so campaigns visited in one sweep tie on
 * lastVisitAt as they did when one process ran the whole sweep.
 * Throws ContinueLater when the
 * invocation's subrequest budget runs low; the cursor is saved first, and the
 * job runner sends the same job again so the campaign carries on.
 */
export async function sweepYouTubeCampaign(
  automationId: string,
  sweepId: string,
  now: Date = new Date()
): Promise<CampaignSweepResult> {
  const result: CampaignSweepResult = { polled: false, replied: 0, failed: 0, stopped: null };
  const campaign = await prisma.automation.findUnique({
    where: { id: automationId },
    include: { youtubeChannel: true, youtubePollState: true },
  });
  if (
    !campaign ||
    campaign.platform !== "YOUTUBE" ||
    !campaign.isActive ||
    !campaign.postId ||
    !hasReplySource(campaign)
  ) {
    return result;
  }
  const channel = campaign.youtubeChannel;
  if (!channel || channel.tokenError) return result;

  // Once the sweep's reply cap is spent, campaigns not yet visited wait for
  // the next sweep untouched, as the single-process sweep did by stopping.
  // Visiting them would spend quota on listing and mark them visited, which
  // would put a busy video ahead of them again next time.
  if (!(await sweepHasReplySlots(sweepId))) {
    result.stopped = "sweep_cap";
    return result;
  }

  const accessToken = await getAccessToken(channel);
  if (!accessToken) return result;

  await prisma.youTubePollState.upsert({
    where: { automationId: campaign.id },
    create: { automationId: campaign.id, lastVisitAt: now },
    update: { lastVisitAt: now },
  });

  const sweep: Sweep = { now, id: sweepId, stopped: null };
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
    await sweepCampaign(
      campaign,
      channel,
      campaign.postId,
      accessToken,
      campaign.youtubePollState?.cursorAt ?? null,
      sweep,
      stat
    );
  } catch (error) {
    if (error instanceof ContinueLater) {
      await recordSweep(campaign, stat);
      throw error;
    }
    forgetTokenOnAuthError(channel, error);
    stat.errors.push(error instanceof Error ? error.message : "Unknown error");
  }

  // A campaign the sweep stopped in stays due, so the next sweep returns to it.
  if (!sweep.stopped) {
    await prisma.youTubePollState.update({
      where: { automationId: campaign.id },
      data: { lastPollAt: now },
    });
  }
  await recordSweep(campaign, stat);

  result.polled = true;
  result.replied = stat.replied;
  result.failed = stat.failed;
  result.stopped = sweep.stopped;
  return result;
}
