/**
 * YouTube reply campaigns: the poller that lists a video's comments and
 * replies publicly. Google is mocked at fetch and the database at its module.
 * The Coordinator is an in-memory fake, so the real quota counter and the
 * per-sweep reply cap run against it. Keyword matching and message rendering
 * are the real implementations.
 *
 * On Cloudflare a sweep is dueYouTubeCampaigns, then one sweepYouTubeCampaign
 * job per due campaign with a shared sweep id. pollYouTubeCampaigns below
 * runs those in order, as the jobs queue (concurrency 1) does.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fakeCoordinator, resetCoordinators } from "./helpers/fake-coordinator";

type PollState = { cursorAt?: Date | null; lastPollAt?: Date | null; lastVisitAt?: Date | null };

const {
  mockPrisma,
  campaigns,
  pollStates,
  mockReserveYouTubeReply,
  mockFirstInWindow,
  mockWriteReply,
} = vi.hoisted(() => {
  // The YouTubePollState rows, by automation id.
  const pollStates = new Map<string, PollState>();
  // The Automation rows the poller sees.
  const campaigns: { list: Record<string, unknown>[] } = { list: [] };
  const withState = (row: Record<string, unknown>) => ({
    ...row,
    youtubePollState: pollStates.has(row.id as string)
      ? { automationId: row.id, cursorAt: null, lastPollAt: null, lastVisitAt: null, ...pollStates.get(row.id as string) }
      : null,
  });
  const merge = (automationId: string, data: PollState) =>
    pollStates.set(automationId, { ...(pollStates.get(automationId) ?? {}), ...data });
  return {
    campaigns,
    pollStates,
    mockPrisma: {
      automation: {
        findMany: vi.fn(async () => campaigns.list.map(withState)),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          const row = campaigns.list.find((c) => c.id === where.id);
          return row ? withState(row) : null;
        }),
      },
      youTubePollState: {
        upsert: vi.fn(
          async ({
            where,
            create,
            update,
          }: {
            where: { automationId: string };
            create: PollState & { automationId: string };
            update: PollState;
          }) => {
            if (pollStates.has(where.automationId)) merge(where.automationId, update);
            else {
              const rest: PollState & { automationId?: string } = { ...create };
              delete rest.automationId;
              merge(where.automationId, rest);
            }
            return {};
          }
        ),
        update: vi.fn(
          async ({ where, data }: { where: { automationId: string }; data: PollState }) => {
            if (!pollStates.has(where.automationId)) throw new Error("Record to update not found");
            merge(where.automationId, data);
            return {};
          }
        ),
      },
      youTubeReplyLog: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
      youTubeChannel: { updateMany: vi.fn() },
      operationalEvent: { create: vi.fn() },
    },
    mockReserveYouTubeReply: vi.fn(),
    mockFirstInWindow: vi.fn(),
    mockWriteReply: vi.fn(),
  };
});

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/cloudflare/env", async () =>
  (await import("./helpers/fake-coordinator")).fakeEnvModule()
);
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: (value: string) => `plain:${value}` }));
vi.mock("@/lib/ops/first-in-window", () => ({ firstInWindow: mockFirstInWindow }));
vi.mock("@/lib/campaigns/reply-rotation", () => ({
  reserveYouTubeReply: mockReserveYouTubeReply,
}));
vi.mock("@/lib/replies/writer", () => ({ writeReply: mockWriteReply }));

import {
  clearAccessTokenCache,
  dueYouTubeCampaigns,
  isDue,
  pollEveryMs,
  sweepYouTubeCampaign,
  type CampaignSweepResult,
} from "../lib/youtube/poller";
import { ContinueLater } from "../lib/cloudflare/budget";

/** One sweep: the due campaigns, each polled in turn under one sweep id. */
async function pollYouTubeCampaigns(now: Date, sweepId = `sweep_${now.getTime()}`) {
  const summary = {
    polled: 0,
    replied: 0,
    failed: 0,
    stopped: null as CampaignSweepResult["stopped"],
  };
  for (const id of await dueYouTubeCampaigns(now)) {
    const result = await sweepYouTubeCampaign(id, sweepId, now);
    if (result.polled) summary.polled += 1;
    summary.replied += result.replied;
    summary.failed += result.failed;
    summary.stopped = summary.stopped ?? result.stopped;
  }
  return summary;
}

function cursorOf(automationId: string): string | undefined {
  return pollStates.get(automationId)?.cursorAt?.toISOString();
}

function lastPollOf(automationId: string): Date | undefined {
  return pollStates.get(automationId)?.lastPollAt ?? undefined;
}

function setCursor(automationId: string, iso: string) {
  pollStates.set(automationId, { ...pollStates.get(automationId), cursorAt: new Date(iso) });
}

function clearLastPoll(automationId: string) {
  pollStates.set(automationId, { ...pollStates.get(automationId), lastPollAt: null });
}

/** The units reserved against the daily quota, in order. */
function units(): number[] {
  return fakeCoordinator("yt-quota").reserve.mock.calls.map((call) => call[1]);
}

const NOW = new Date("2026-11-22T12:00:00Z");
const CHANNEL_ID = "UCchannel";

const channel = {
  id: "ytch_1",
  workspaceId: "ws_1",
  channelId: CHANNEL_ID,
  title: "Apurv",
  refreshToken: "enc_refresh",
  scope: "youtube.force-ssl",
  tokenError: null as string | null,
  connectedAt: NOW,
  updatedAt: NOW,
};

function campaign(overrides: Record<string, unknown> = {}) {
  return {
    id: "auto_yt_1",
    workspaceId: "ws_1",
    platform: "YOUTUBE",
    name: "2026-11-nvidia-streak",
    postId: "vid123",
    keywords: [] as string[],
    matchAnyWord: true,
    wholeWordMatch: true,
    publicReplyMessages: ["Thanks, {username}.", "Sources are in the description."],
    isActive: true,
    // One hour old, so it is polled every sweep.
    createdAt: new Date(NOW.getTime() - 60 * 60_000),
    youtubeChannel: { ...channel },
    ...overrides,
  };
}

type Thread = ReturnType<typeof thread>;

function thread(
  id: string,
  publishedAt: string,
  text = "Great video",
  opts: { author?: string; repliedByChannel?: boolean; totalReplyCount?: number } = {}
) {
  return {
    id,
    snippet: {
      totalReplyCount: opts.totalReplyCount,
      topLevelComment: {
        id,
        snippet: {
          textDisplay: text,
          authorDisplayName: `@user_${id}`,
          authorChannelId: { value: opts.author ?? `UCviewer_${id}` },
          publishedAt,
        },
      },
    },
    replies: opts.repliedByChannel
      ? {
          comments: [
            {
              id: `${id}.r1`,
              snippet: {
                authorChannelId: { value: CHANNEL_ID },
                publishedAt,
              },
            },
          ],
        }
      : undefined,
  };
}

// Google responses, set per test.
let pages: { items: Thread[]; nextPageToken?: string }[];
let tokenResponse: { status: number; body: Record<string, unknown> };
let insertResponse: (parentId: string) => { status: number; body: Record<string, unknown> };
// Replies returned by comments.list, by parent comment id.
let replyLists: Record<string, { snippet: { authorChannelId: { value: string } } }[]>;
const inserted: { parentId: string; text: string }[] = [];
const fetchMock = vi.fn();

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  clearAccessTokenCache();
  resetCoordinators();
  pollStates.clear();
  inserted.length = 0;
  vi.stubEnv("GOOGLE_CLIENT_ID", "client");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "secret");

  pages = [{ items: [] }];
  tokenResponse = { status: 200, body: { access_token: "at_1", expires_in: 3600 } };
  insertResponse = (parentId) => ({ status: 200, body: { id: `${parentId}.reply` } });
  replyLists = {};

  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "oauth2.googleapis.com") {
      return json(tokenResponse.status, tokenResponse.body);
    }
    if (url.pathname.endsWith("/commentThreads")) {
      const token = url.searchParams.get("pageToken");
      const index = token ? Number(token) : 0;
      return json(200, pages[index] ?? { items: [] });
    }
    if (url.pathname.endsWith("/comments") && (init?.method ?? "GET") === "GET") {
      const parentId = url.searchParams.get("parentId") ?? "";
      return json(200, { items: replyLists[parentId] ?? [] });
    }
    if (url.pathname.endsWith("/comments") && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      inserted.push({ parentId: body.snippet.parentId, text: body.snippet.textOriginal });
      const result = insertResponse(body.snippet.parentId);
      return json(result.status, result.body);
    }
    throw new Error(`unexpected fetch ${input}`);
  });
  vi.stubGlobal("fetch", fetchMock);

  campaigns.list = [campaign()];
  mockPrisma.youTubeReplyLog.findUnique.mockResolvedValue(null);
  mockPrisma.youTubeReplyLog.update.mockResolvedValue({});
  mockPrisma.youTubeReplyLog.create.mockResolvedValue({});
  mockPrisma.youTubeChannel.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.operationalEvent.create.mockResolvedValue({});
  mockFirstInWindow.mockResolvedValue(true);
  mockReserveYouTubeReply.mockImplementation(
    async ({ comment }: { comment: { commentId: string } }) => ({
      logId: `log_${comment.commentId}`,
      replyText: "Thanks, {username}.",
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("cadence", () => {
  const MIN = 60_000;
  const DAY = 24 * 60 * MIN;

  it("polls every 5 minutes, then hourly, then every 6 hours", () => {
    expect(pollEveryMs(0)).toBe(60 * MIN);
    expect(pollEveryMs(3 * DAY)).toBe(60 * MIN);
    expect(pollEveryMs(30 * DAY - 1)).toBe(60 * MIN);
    expect(pollEveryMs(30 * DAY)).toBe(6 * 60 * MIN);
  });

  it("is due when never polled, or when the interval has passed", () => {
    const now = NOW.getTime();
    expect(isDue(null, 0, now)).toBe(true);
    expect(isDue(now - 2 * MIN, 0, now)).toBe(false);
    // A sweep that ran a few seconds less than an hour ago still counts as due.
    expect(isDue(now - 60 * MIN + 10_000, 0, now)).toBe(true);
    expect(isDue(now - 30 * MIN, 10 * DAY, now)).toBe(false);
    expect(isDue(now - 60 * MIN, 10 * DAY, now)).toBe(true);
  });

  it("skips a campaign polled too recently", async () => {
    pollStates.set("auto_yt_1", { lastPollAt: new Date(NOW.getTime() - 60_000) });
    const summary = await pollYouTubeCampaigns(NOW);
    expect(summary.polled).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("pollYouTubeCampaigns", () => {
  it("only loads active YouTube campaigns with a video", async () => {
    await pollYouTubeCampaigns(NOW);
    expect(mockPrisma.automation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { platform: "YOUTUBE", isActive: true, postId: { not: null } },
      })
    );
  });

  it("replies to new comments oldest first and moves the cursor", async () => {
    pages = [
      {
        items: [
          thread("c2", "2026-11-22T11:30:00Z"),
          thread("c1", "2026-11-22T11:10:00Z"),
        ],
      },
    ];

    const summary = await pollYouTubeCampaigns(NOW);

    expect(summary.replied).toBe(2);
    expect(inserted.map((i) => i.parentId)).toEqual(["c1", "c2"]);
    // {username} is filled with the commenter's display name.
    expect(inserted[0].text).toBe("Thanks, @user_c1.");
    expect(mockPrisma.youTubeReplyLog.update).toHaveBeenCalledWith({
      where: { id: "log_c1" },
      data: { status: "SENT", replyId: "c1.reply", attempts: 1, error: null },
    });
    expect(cursorOf("auto_yt_1")).toBe("2026-11-22T11:30:00.000Z");
    expect(lastPollOf("auto_yt_1")).toEqual(NOW);
    // A list page costs 1 unit and a reply 50.
    expect(units()).toEqual([1, 50, 50]);
    // Every request carries the refreshed access token.
    const listCall = fetchMock.mock.calls.find(([u]) => String(u).includes("commentThreads"));
    expect((listCall?.[1] as RequestInit).headers).toMatchObject({
      Authorization: "Bearer at_1",
    });
  });

  it("skips the channel's own comment", async () => {
    pages = [
      { items: [thread("own", "2026-11-22T11:00:00Z", "Which number surprised you?", { author: CHANNEL_ID })] },
    ];
    await pollYouTubeCampaigns(NOW);
    expect(inserted).toEqual([]);
    expect(mockReserveYouTubeReply).not.toHaveBeenCalled();
  });

  it("skips a comment that already has a SENT log, or failed for good", async () => {
    pages = [
      {
        items: [
          thread("done", "2026-11-22T11:00:00Z"),
          thread("dead", "2026-11-22T10:00:00Z"),
        ],
      },
    ];
    mockPrisma.youTubeReplyLog.findUnique.mockImplementation(
      async ({ where }: { where: { automationId_commentId: { commentId: string } } }) =>
        where.automationId_commentId.commentId === "done"
          ? { id: "l1", status: "SENT", attempts: 1 }
          : { id: "l2", status: "FAILED", attempts: 3 }
    );
    await pollYouTubeCampaigns(NOW);
    expect(inserted).toEqual([]);
  });

  it("skips a comment the channel already replied to, and records a lost write as SENT", async () => {
    pages = [
      { items: [thread("c1", "2026-11-22T11:00:00Z", "hi", { repliedByChannel: true })] },
    ];
    mockPrisma.youTubeReplyLog.findUnique.mockResolvedValue({
      id: "log_pending",
      status: "PENDING",
      attempts: 0,
    });
    await pollYouTubeCampaigns(NOW);
    expect(inserted).toEqual([]);
    expect(mockPrisma.youTubeReplyLog.update).toHaveBeenCalledWith({
      where: { id: "log_pending" },
      data: { status: "SENT", error: null },
    });
  });

  it("records a FAILED reply as SENT when the channel's reply is on the thread", async () => {
    pages = [
      { items: [thread("c1", "2026-11-22T11:00:00Z", "hi", { repliedByChannel: true })] },
    ];
    mockPrisma.youTubeReplyLog.findUnique.mockResolvedValue({
      id: "log_timed_out",
      status: "FAILED",
      attempts: 1,
    });
    await pollYouTubeCampaigns(NOW);
    expect(inserted).toEqual([]);
    expect(mockPrisma.youTubeReplyLog.update).toHaveBeenCalledWith({
      where: { id: "log_timed_out" },
      data: { status: "SENT", error: null },
    });
  });

  it("reads the full reply list before retrying, when the thread shows only some replies", async () => {
    pages = [
      { items: [thread("c1", "2026-11-22T11:00:00Z", "hi", { totalReplyCount: 9 })] },
    ];
    mockPrisma.youTubeReplyLog.findUnique.mockResolvedValue({
      id: "log_timed_out",
      status: "FAILED",
      attempts: 1,
    });
    replyLists = { c1: [{ snippet: { authorChannelId: { value: CHANNEL_ID } } }] };

    await pollYouTubeCampaigns(NOW);

    expect(inserted).toEqual([]);
    expect(mockPrisma.youTubeReplyLog.update).toHaveBeenCalledWith({
      where: { id: "log_timed_out" },
      data: { status: "SENT", error: null },
    });
    // One list page for the threads, one for the replies.
    expect(units()).toEqual([1, 1]);
  });

  it("retries after the full reply list shows no reply from the channel", async () => {
    pages = [
      { items: [thread("c1", "2026-11-22T11:00:00Z", "hi", { totalReplyCount: 9 })] },
    ];
    mockPrisma.youTubeReplyLog.findUnique.mockResolvedValue({
      id: "log_c1",
      status: "FAILED",
      attempts: 1,
    });
    replyLists = { c1: [{ snippet: { authorChannelId: { value: "UCsomeoneelse" } } }] };

    await pollYouTubeCampaigns(NOW);

    expect(inserted.map((i) => i.parentId)).toEqual(["c1"]);
    expect(mockPrisma.youTubeReplyLog.update).toHaveBeenCalledWith({
      where: { id: "log_c1" },
      data: { status: "SENT", replyId: "c1.reply", attempts: 2, error: null },
    });
  });

  it("does not read the reply list for a comment it never tried", async () => {
    pages = [
      { items: [thread("c1", "2026-11-22T11:00:00Z", "hi", { totalReplyCount: 9 })] },
    ];
    await pollYouTubeCampaigns(NOW);
    const replyListCalls = fetchMock.mock.calls.filter(([u]) =>
      String(u).includes("/comments?") && String(u).includes("parentId")
    );
    expect(replyListCalls).toHaveLength(0);
    expect(inserted.map((i) => i.parentId)).toEqual(["c1"]);
  });

  it("matches keywords with the real matcher when matchAnyWord is off", async () => {
    campaigns.list = [
      campaign({ matchAnyWord: false, keywords: ["SOURCES"] }),
    ];
    pages = [
      {
        items: [
          thread("yes", "2026-11-22T11:30:00Z", "sources please!"),
          thread("no", "2026-11-22T11:20:00Z", "nice edit"),
        ],
      },
    ];
    await pollYouTubeCampaigns(NOW);
    expect(inserted.map((i) => i.parentId)).toEqual(["yes"]);
    expect(mockReserveYouTubeReply).toHaveBeenCalledWith(
      expect.objectContaining({ matchedKeyword: "SOURCES" })
    );
  });

  it("stops at the per-sweep cap and keeps the cursor before the first unhandled comment", async () => {
    vi.stubEnv("YOUTUBE_MAX_REPLIES_PER_SWEEP", "2");
    pages = [
      {
        items: [
          thread("c3", "2026-11-22T11:30:00Z"),
          thread("c2", "2026-11-22T11:20:00Z"),
          thread("c1", "2026-11-22T11:10:00Z"),
        ],
      },
    ];

    const summary = await pollYouTubeCampaigns(NOW);

    expect(summary.stopped).toBe("sweep_cap");
    expect(inserted.map((i) => i.parentId)).toEqual(["c1", "c2"]);
    expect(cursorOf("auto_yt_1")).toBe("2026-11-22T11:20:00.000Z");
    // Not marked as polled, so the next sweep returns to it.
    expect(lastPollOf("auto_yt_1")).toBeUndefined();
  });

  it("holds the cursor before a reply that failed and can be retried", async () => {
    pages = [
      {
        items: [
          thread("c2", "2026-11-22T11:30:00Z"),
          thread("c1", "2026-11-22T11:10:00Z"),
        ],
      },
    ];
    setCursor("auto_yt_1", "2026-11-22T11:00:00.000Z");
    insertResponse = (parentId) =>
      parentId === "c1"
        ? { status: 500, body: { error: { message: "backend error" } } }
        : { status: 200, body: { id: "ok" } };

    const summary = await pollYouTubeCampaigns(NOW);

    expect(summary.failed).toBe(1);
    expect(summary.replied).toBe(1);
    expect(mockPrisma.youTubeReplyLog.update).toHaveBeenCalledWith({
      where: { id: "log_c1" },
      data: expect.objectContaining({ status: "FAILED", attempts: 1 }),
    });
    expect(cursorOf("auto_yt_1")).toBe("2026-11-22T11:00:00.000Z");
  });

  it("does not retry a reply that can never succeed", async () => {
    pages = [{ items: [thread("gone", "2026-11-22T11:30:00Z")] }];
    insertResponse = () => ({
      status: 404,
      body: { error: { message: "not found", errors: [{ reason: "parentCommentNotFound" }] } },
    });
    await pollYouTubeCampaigns(NOW);
    expect(mockPrisma.youTubeReplyLog.update).toHaveBeenCalledWith({
      where: { id: "log_gone" },
      data: expect.objectContaining({ status: "FAILED", attempts: 3 }),
    });
    expect(cursorOf("auto_yt_1")).toBe("2026-11-22T11:30:00.000Z");
  });

  it("retries a reply that hit a 403 rate limit", async () => {
    pages = [{ items: [thread("c1", "2026-11-22T11:30:00Z")] }];
    setCursor("auto_yt_1", "2026-11-22T11:00:00.000Z");
    insertResponse = () => ({
      status: 403,
      body: { error: { message: "slow down", errors: [{ reason: "rateLimitExceeded" }] } },
    });
    await pollYouTubeCampaigns(NOW);
    expect(mockPrisma.youTubeReplyLog.update).toHaveBeenCalledWith({
      where: { id: "log_c1" },
      data: expect.objectContaining({ status: "FAILED", attempts: 1 }),
    });
    expect(cursorOf("auto_yt_1")).toBe("2026-11-22T11:00:00.000Z");
  });

  it("drops the cached access token after a 401", async () => {
    pages = [{ items: [thread("c1", "2026-11-22T11:30:00Z")] }];
    insertResponse = () => ({ status: 401, body: { error: { message: "revoked" } } });
    const tokenCalls = () =>
      fetchMock.mock.calls.filter(([u]) => String(u).includes("oauth2.googleapis.com")).length;

    await pollYouTubeCampaigns(NOW);
    expect(tokenCalls()).toBe(1);
    clearLastPoll("auto_yt_1");
    await pollYouTubeCampaigns(NOW);
    expect(tokenCalls()).toBe(2);
  });

  it("lists due campaigns least recently visited first, so a busy video cannot starve the rest", async () => {
    campaigns.list = [
      campaign({ id: "busy", postId: "vid_busy" }),
      campaign({ id: "older", postId: "vid_older" }),
      campaign({ id: "oldest", postId: "vid_oldest" }),
    ];
    // busy ended the last sweep at the reply cap: visited, but still due.
    pollStates.set("busy", { lastVisitAt: new Date(NOW.getTime() - 60_000) });
    pollStates.set("oldest", { lastVisitAt: new Date(NOW.getTime() - 120_000) });

    // Never visited comes first, then the longest ago.
    expect(await dueYouTubeCampaigns(NOW)).toEqual(["older", "oldest", "busy"]);
  });

  it("keeps the newest-first order among campaigns never visited", async () => {
    campaigns.list = [
      campaign({ id: "newer", postId: "v1" }),
      campaign({ id: "older", postId: "v2" }),
    ];
    expect(await dueYouTubeCampaigns(NOW)).toEqual(["newer", "older"]);
    expect(mockPrisma.automation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: { youtubeChannel: true, youtubePollState: true },
        orderBy: { createdAt: "desc" },
      })
    );
  });

  it("stops a busy campaign at the cap and marks it visited but not polled", async () => {
    vi.stubEnv("YOUTUBE_MAX_REPLIES_PER_SWEEP", "1");
    pages = [
      {
        items: [
          thread("c2", "2026-11-22T11:40:00Z"),
          thread("c1", "2026-11-22T11:30:00Z"),
        ],
      },
    ];

    await pollYouTubeCampaigns(NOW);

    expect(inserted.map((i) => i.parentId)).toEqual(["c1"]);
    expect(pollStates.get("auto_yt_1")?.lastVisitAt).toEqual(NOW);
    expect(lastPollOf("auto_yt_1")).toBeUndefined();
    expect(await dueYouTubeCampaigns(new Date(NOW.getTime() + 60_000))).toEqual(["auto_yt_1"]);
  });

  // A campaign reached after the sweep's cap is spent is left alone, so it
  // keeps its older visit time and goes first in the next sweep.
  it("lets the other campaign reply in the next sweep after a busy video took the cap", async () => {
    vi.stubEnv("YOUTUBE_MAX_REPLIES_PER_SWEEP", "1");
    campaigns.list = [
      campaign({ id: "busy", postId: "vid_busy" }),
      campaign({ id: "older", postId: "vid_older" }),
    ];
    // A comment that got its reply has a SENT row from then on.
    mockPrisma.youTubeReplyLog.findUnique.mockImplementation(
      async ({ where }: { where: { automationId_commentId: { commentId: string } } }) =>
        inserted.some((i) => i.parentId === where.automationId_commentId.commentId)
          ? { id: "sent", status: "SENT", attempts: 1 }
          : null
    );
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.hostname === "oauth2.googleapis.com") {
        return json(200, { access_token: "at_1", expires_in: 3600 });
      }
      if (url.pathname.endsWith("/commentThreads")) {
        const video = url.searchParams.get("videoId");
        return json(200, {
          items: [
            thread(`${video}_b`, "2026-11-22T11:40:00Z"),
            thread(`${video}_a`, "2026-11-22T11:30:00Z"),
          ],
        });
      }
      const body = JSON.parse(String(init?.body));
      inserted.push({ parentId: body.snippet.parentId, text: body.snippet.textOriginal });
      return json(200, { id: "ok" });
    });

    await pollYouTubeCampaigns(NOW);
    expect(inserted.map((i) => i.parentId)).toEqual(["vid_busy_a"]);

    // The busy campaign stopped at the cap and is still due; the next sweep
    // should start with the other one.
    await pollYouTubeCampaigns(new Date(NOW.getTime() + 60 * 60_000));
    expect(inserted.map((i) => i.parentId)).toEqual(["vid_busy_a", "vid_older_a"]);
  });

  it("shares the reply cap across the campaigns of one sweep, and resets it for the next", async () => {
    vi.stubEnv("YOUTUBE_MAX_REPLIES_PER_SWEEP", "3");
    campaigns.list = [
      campaign({ id: "first", postId: "vid_first" }),
      campaign({ id: "second", postId: "vid_second" }),
    ];
    fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.hostname === "oauth2.googleapis.com") {
        return json(200, { access_token: "at_1", expires_in: 3600 });
      }
      if (url.pathname.endsWith("/commentThreads")) {
        const video = url.searchParams.get("videoId");
        return json(200, {
          items: [
            thread(`${video}_b`, "2026-11-22T11:40:00Z"),
            thread(`${video}_a`, "2026-11-22T11:30:00Z"),
          ],
        });
      }
      const body = JSON.parse(String(init?.body));
      inserted.push({ parentId: body.snippet.parentId, text: body.snippet.textOriginal });
      return json(200, { id: "ok" });
    });

    const first = await sweepYouTubeCampaign("first", "sweep_A", NOW);
    const second = await sweepYouTubeCampaign("second", "sweep_A", NOW);

    expect(first).toEqual({ polled: true, replied: 2, failed: 0, stopped: null });
    expect(second).toEqual({ polled: true, replied: 1, failed: 0, stopped: "sweep_cap" });
    expect(inserted.map((i) => i.parentId)).toEqual([
      "vid_first_a",
      "vid_first_b",
      "vid_second_a",
    ]);
    expect(fakeCoordinator("yt-sweep").reserve).toHaveBeenCalledWith(
      "replies:sweep_A",
      1,
      3,
      6 * 60 * 60_000
    );

    // A new sweep has its own cap.
    const next = await sweepYouTubeCampaign("second", "sweep_B", NOW);
    expect(next.stopped).toBeNull();
    expect(inserted.at(-1)?.parentId).toBe("vid_second_b");
  });

  it("writes an error-only sweep event at most once per window", async () => {
    fetchMock.mockImplementation(async (input: string) => {
      const url = new URL(input);
      if (url.hostname === "oauth2.googleapis.com") {
        return json(200, { access_token: "at_1", expires_in: 3600 });
      }
      return json(404, { error: { message: "gone", errors: [{ reason: "videoNotFound" }] } });
    });
    mockFirstInWindow.mockResolvedValueOnce(true).mockResolvedValue(false);

    await pollYouTubeCampaigns(NOW);
    clearLastPoll("auto_yt_1");
    await pollYouTubeCampaigns(NOW);

    expect(mockFirstInWindow).toHaveBeenCalledWith("yt:sweep-error:auto_yt_1", 3600);
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(1);
  });

  it("stops the sweep and exhausts the day when Google answers quotaExceeded", async () => {
    campaigns.list = [
      campaign(),
      campaign({ id: "auto_yt_2", postId: "vid456" }),
    ];
    pages = [{ items: [thread("c1", "2026-11-22T11:30:00Z")] }];
    insertResponse = () => ({
      status: 403,
      body: { error: { message: "quota", errors: [{ reason: "quotaExceeded" }] } },
    });

    const summary = await pollYouTubeCampaigns(NOW);

    expect(summary.stopped).toBe("quota_exceeded");
    // The day is marked spent, so the next campaign of the sweep stops too.
    expect(await fakeCoordinator("yt-quota").count("used:2026-11-22")).toBe(8000);
    // The reserved row stays PENDING, so the same text goes out after the reset.
    expect(mockPrisma.youTubeReplyLog.update).not.toHaveBeenCalled();
    // The second campaign is not listed.
    const listed = fetchMock.mock.calls.filter(([u]) => String(u).includes("commentThreads"));
    expect(listed).toHaveLength(1);
  });

  it("logs the daily cap once", async () => {
    // Earlier work used up today's cap.
    await fakeCoordinator("yt-quota").put("used:2026-11-22", "8000", 86_400_000);

    const first = await pollYouTubeCampaigns(NOW);
    await pollYouTubeCampaigns(NOW);

    expect(first.stopped).toBe("quota_cap");
    const capEvents = mockPrisma.operationalEvent.create.mock.calls.filter(([arg]) =>
      String(arg.data.message).includes("daily quota cap (8000 units)")
    );
    expect(capEvents).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("commentThreads"))).toBe(false);
  });

  it("sets tokenError once when Google rejects the refresh token", async () => {
    tokenResponse = {
      status: 400,
      body: { error: "invalid_grant", error_description: "Token has been expired or revoked." },
    };
    mockPrisma.youTubeChannel.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValue({ count: 0 });

    await pollYouTubeCampaigns(NOW);
    await pollYouTubeCampaigns(NOW);

    expect(mockPrisma.youTubeChannel.updateMany).toHaveBeenCalledWith({
      where: { id: "ytch_1", tokenError: null },
      data: { tokenError: expect.stringContaining("expired or revoked") },
    });
    const tokenEvents = mockPrisma.operationalEvent.create.mock.calls.filter(
      ([arg]) => arg.data.source === "TOKEN_REFRESH"
    );
    expect(tokenEvents).toHaveLength(1);
    expect(inserted).toEqual([]);
  });

  it("skips a channel that already has a token error", async () => {
    campaigns.list = [
      campaign({ youtubeChannel: { ...channel, tokenError: "invalid_grant" } }),
    ];
    await pollYouTubeCampaigns(NOW);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("warns when four pages do not reach back to the cursor", async () => {
    setCursor("auto_yt_1", "2026-11-22T00:00:00.000Z");
    pages = [0, 1, 2, 3].map((p) => ({
      items: [thread(`p${p}`, `2026-11-22T1${1 - Math.floor(p / 2)}:${50 - p * 10}:00Z`)],
      nextPageToken: String(p + 1),
    }));

    await pollYouTubeCampaigns(NOW);

    const listed = fetchMock.mock.calls.filter(([u]) => String(u).includes("commentThreads"));
    expect(listed).toHaveLength(4);
    const warning = mockPrisma.operationalEvent.create.mock.calls.find(
      ([arg]) => arg.data.level === "WARNING"
    );
    expect(warning?.[0].data.payload.warnings[0]).toContain("without reaching the last poll");
  });
});

describe("written replies", () => {
  const CONTEXT = "The board voted Jensen Huang back as CEO.";

  beforeEach(() => {
    campaigns.list = [
      campaign({ replyContext: CONTEXT, publicReplyMessages: [] }),
    ];
    mockReserveYouTubeReply.mockImplementation(
      async ({ comment, text }: { comment: { commentId: string }; text?: string }) => ({
        logId: `log_${comment.commentId}`,
        replyText: text ?? "canned",
      })
    );
  });

  it("posts the reply the writer wrote for that comment", async () => {
    pages = [{ items: [thread("c1", "2026-11-22T11:10:00Z", "He is the company.")] }];
    mockWriteReply.mockResolvedValue({
      action: "reply",
      text: "The board seems to agree, it brought him back within days.",
    });

    const summary = await pollYouTubeCampaigns(NOW);

    expect(mockWriteReply).toHaveBeenCalledWith({
      platform: "youtube",
      context: CONTEXT,
      comment: "He is the company.",
      authorName: "@user_c1",
    });
    expect(mockReserveYouTubeReply).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "The board seems to agree, it brought him back within days.",
      })
    );
    expect(inserted).toEqual([
      {
        parentId: "c1",
        text: "The board seems to agree, it brought him back within days.",
      },
    ]);
    expect(summary.replied).toBe(1);
  });

  it("records a skip and posts nothing", async () => {
    pages = [{ items: [thread("c1", "2026-11-22T11:10:00Z", "lol")] }];
    mockWriteReply.mockResolvedValue({ action: "skip", reason: "joke, nothing to add" });

    await pollYouTubeCampaigns(NOW);

    expect(inserted).toEqual([]);
    expect(mockReserveYouTubeReply).not.toHaveBeenCalled();
    expect(mockPrisma.youTubeReplyLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        commentId: "c1",
        status: "SKIPPED",
        replyText: "joke, nothing to add",
      }),
    });
    // The cursor moves past a skipped comment.
    expect(cursorOf("auto_yt_1")).toBe("2026-11-22T11:10:00.000Z");
  });

  it("does not ask again about a comment it skipped", async () => {
    pages = [{ items: [thread("c1", "2026-11-22T11:10:00Z")] }];
    mockPrisma.youTubeReplyLog.findUnique.mockResolvedValue({
      id: "log_c1",
      status: "SKIPPED",
      attempts: 0,
    });

    await pollYouTubeCampaigns(NOW);

    expect(mockWriteReply).not.toHaveBeenCalled();
    expect(inserted).toEqual([]);
  });

  it("posts nothing and keeps the cursor when the writer fails", async () => {
    pages = [
      {
        items: [
          thread("c2", "2026-11-22T11:30:00Z"),
          thread("c1", "2026-11-22T11:10:00Z"),
        ],
      },
    ];
    mockWriteReply.mockRejectedValue(new Error("ADAPTION_API_KEY is not set"));

    await pollYouTubeCampaigns(NOW);

    expect(inserted).toEqual([]);
    expect(units()).not.toContain(50);
    // Stopped at the first comment, so the next sweep starts there again.
    expect(mockWriteReply).toHaveBeenCalledTimes(1);
    expect(cursorOf("auto_yt_1")).toBeUndefined();
  });

  it("reuses the text of an earlier attempt without asking the writer", async () => {
    pages = [{ items: [thread("c1", "2026-11-22T11:10:00Z")] }];
    mockPrisma.youTubeReplyLog.findUnique.mockResolvedValue({
      id: "log_c1",
      status: "FAILED",
      attempts: 1,
    });
    mockReserveYouTubeReply.mockResolvedValue({ logId: "log_c1", replyText: "Earlier text." });

    await pollYouTubeCampaigns(NOW);

    expect(mockWriteReply).not.toHaveBeenCalled();
    expect(inserted).toEqual([{ parentId: "c1", text: "Earlier text." }]);
  });
});

describe("sweepYouTubeCampaign", () => {
  it("skips a campaign that is gone, paused, on Instagram or has nothing to reply with", async () => {
    campaigns.list = [
      campaign({ id: "paused", isActive: false }),
      campaign({ id: "instagram", platform: "INSTAGRAM" }),
      campaign({ id: "empty", publicReplyMessages: [], replyContext: null }),
      campaign({ id: "no_channel", youtubeChannel: null }),
    ];
    for (const id of ["missing", "paused", "instagram", "empty", "no_channel"]) {
      expect(await sweepYouTubeCampaign(id, "s1", NOW)).toEqual({
        polled: false,
        replied: 0,
        failed: 0,
        stopped: null,
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockPrisma.youTubePollState.upsert).not.toHaveBeenCalled();
    // The query leaves out paused and Instagram rows; the rest are dropped here.
    const due = await dueYouTubeCampaigns(NOW);
    expect(due).not.toContain("empty");
    expect(due).not.toContain("no_channel");
  });

  it("reads a JSON reply list that is not a list as empty", async () => {
    campaigns.list = [campaign({ publicReplyMessages: "not a list" })];
    expect((await sweepYouTubeCampaign("auto_yt_1", "s1", NOW)).polled).toBe(false);
  });

  describe("subrequest budget", () => {
    const BUDGET = Symbol.for("openreply.subrequest-budget");
    const globals = globalThis as Record<symbol, unknown>;
    let left = 100;

    beforeEach(() => {
      left = 100;
      globals[BUDGET] = () => ({ limit: 1000, used: 1000 - left, remaining: () => left });
    });

    afterEach(() => {
      delete globals[BUDGET];
    });

    it("holds a comment whose reply check cannot finish in this run, without continuing", async () => {
      // Enough for a comment, not for a page of its replies as well.
      left = 23;
      setCursor("auto_yt_1", "2026-11-22T11:00:00.000Z");
      pages = [
        {
          items: [
            thread("c2", "2026-11-22T11:30:00Z"),
            thread("c1", "2026-11-22T11:10:00Z", "hi", { totalReplyCount: 9 }),
          ],
        },
      ];
      // c1 was tried before, so its full reply list must be read first.
      mockPrisma.youTubeReplyLog.findUnique.mockImplementation(
        async ({ where }: { where: { automationId_commentId: { commentId: string } } }) =>
          where.automationId_commentId.commentId === "c1"
            ? { id: "log_c1", status: "FAILED", attempts: 1 }
            : null
      );

      const result = await sweepYouTubeCampaign("auto_yt_1", "s1", NOW);

      // No ContinueLater: a continuation would start the same check over.
      expect(result.polled).toBe(true);
      const replyListCalls = fetchMock.mock.calls.filter(([u]) =>
        String(u).includes("parentId")
      );
      expect(replyListCalls).toHaveLength(0);
      // c1 is not replied to and holds the cursor; c2 still goes out.
      expect(inserted.map((i) => i.parentId)).toEqual(["c2"]);
      expect(cursorOf("auto_yt_1")).toBe("2026-11-22T11:00:00.000Z");
      const warning = mockPrisma.operationalEvent.create.mock.calls.find(
        ([arg]) => arg.data.level === "WARNING"
      );
      expect(warning?.[0].data.payload.warnings).toContain(
        "Comment c1 has too many replies to check in one run; held for the next sweep"
      );
    });

    it("saves the cursor and asks to continue when the budget runs low", async () => {
      pages = [
        {
          items: [
            thread("c2", "2026-11-22T11:30:00Z"),
            thread("c1", "2026-11-22T11:10:00Z"),
          ],
        },
      ];
      // The first reply uses up the budget.
      insertResponse = (parentId) => {
        left = 10;
        return { status: 200, body: { id: `${parentId}.reply` } };
      };

      await expect(sweepYouTubeCampaign("auto_yt_1", "s1", NOW)).rejects.toBeInstanceOf(
        ContinueLater
      );

      expect(inserted.map((i) => i.parentId)).toEqual(["c1"]);
      expect(cursorOf("auto_yt_1")).toBe("2026-11-22T11:10:00.000Z");
      // Not polled yet, so the continuation and the next sweep come back.
      expect(lastPollOf("auto_yt_1")).toBeUndefined();
      // The work so far is still reported.
      expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          message: expect.stringContaining("1 replied"),
        }),
      });

      // The continuation picks up at c2 with a fresh budget.
      left = 100;
      mockPrisma.youTubeReplyLog.findUnique.mockImplementation(
        async ({ where }: { where: { automationId_commentId: { commentId: string } } }) =>
          where.automationId_commentId.commentId === "c1"
            ? { id: "log_c1", status: "SENT", attempts: 1 }
            : null
      );
      insertResponse = (parentId) => ({ status: 200, body: { id: `${parentId}.reply` } });
      const result = await sweepYouTubeCampaign("auto_yt_1", "s1", NOW);
      expect(result.replied).toBe(1);
      expect(inserted.map((i) => i.parentId)).toEqual(["c1", "c2"]);
      expect(cursorOf("auto_yt_1")).toBe("2026-11-22T11:30:00.000Z");
      expect(lastPollOf("auto_yt_1")).toEqual(NOW);
    });
  });
});
