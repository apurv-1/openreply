/**
 * YouTube reply campaigns: the poller that lists a video's comments and
 * replies publicly. Google is mocked at fetch; the database, Redis and the
 * quota counter are mocked at their modules. Keyword matching and message
 * rendering are the real implementations.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const {
  mockPrisma,
  redisStore,
  fakeRedis,
  mockReserveUnits,
  mockExhaustDay,
  mockFirstCapOfDay,
  mockReserveYouTubeReply,
  mockFirstInWindow,
  mockWriteReply,
} = vi.hoisted(() => {
  const redisStore = new Map<string, string>();
  return {
    mockPrisma: {
      automation: { findMany: vi.fn() },
      youTubeReplyLog: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
      youTubeChannel: { updateMany: vi.fn() },
      operationalEvent: { create: vi.fn() },
    },
    redisStore,
    fakeRedis: {
      get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
      set: vi.fn(async (key: string, value: string) => {
        redisStore.set(key, String(value));
        return "OK";
      }),
    },
    mockReserveUnits: vi.fn(),
    mockExhaustDay: vi.fn(),
    mockFirstCapOfDay: vi.fn(),
    mockReserveYouTubeReply: vi.fn(),
    mockFirstInWindow: vi.fn(),
    mockWriteReply: vi.fn(),
  };
});

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => fakeRedis }));
vi.mock("@/lib/meta/oauth", () => ({ decryptToken: (value: string) => `plain:${value}` }));
vi.mock("@/lib/youtube/quota", () => ({
  reserveUnits: mockReserveUnits,
  exhaustDay: mockExhaustDay,
  firstCapOfDay: mockFirstCapOfDay,
  dailyQuotaCap: () => 8000,
}));
vi.mock("@/lib/ops/first-in-window", () => ({ firstInWindow: mockFirstInWindow }));
vi.mock("@/lib/campaigns/reply-rotation", () => ({
  reserveYouTubeReply: mockReserveYouTubeReply,
}));
vi.mock("@/lib/replies/writer", () => ({ writeReply: mockWriteReply }));

import {
  clearAccessTokenCache,
  isDue,
  pollEveryMs,
  pollYouTubeCampaigns,
} from "../lib/youtube/poller";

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
  redisStore.clear();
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

  mockPrisma.automation.findMany.mockResolvedValue([campaign()]);
  mockPrisma.youTubeReplyLog.findUnique.mockResolvedValue(null);
  mockPrisma.youTubeReplyLog.update.mockResolvedValue({});
  mockPrisma.youTubeReplyLog.create.mockResolvedValue({});
  mockPrisma.youTubeChannel.updateMany.mockResolvedValue({ count: 1 });
  mockPrisma.operationalEvent.create.mockResolvedValue({});
  mockReserveUnits.mockResolvedValue(true);
  mockFirstCapOfDay.mockResolvedValue(true);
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
    redisStore.set("yt:lastpoll:auto_yt_1", String(NOW.getTime() - 60_000));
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
    expect(redisStore.get("yt:cursor:auto_yt_1")).toBe("2026-11-22T11:30:00.000Z");
    expect(redisStore.get("yt:lastpoll:auto_yt_1")).toBe(String(NOW.getTime()));
    // A list page costs 1 unit and a reply 50.
    expect(mockReserveUnits.mock.calls.map((c) => c[0])).toEqual([1, 50, 50]);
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
    expect(mockReserveUnits.mock.calls.map((c) => c[0])).toEqual([1, 1]);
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
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign({ matchAnyWord: false, keywords: ["SOURCES"] }),
    ]);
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
    expect(redisStore.get("yt:cursor:auto_yt_1")).toBe("2026-11-22T11:20:00.000Z");
    // Not marked as polled, so the next sweep returns to it.
    expect(redisStore.has("yt:lastpoll:auto_yt_1")).toBe(false);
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
    redisStore.set("yt:cursor:auto_yt_1", "2026-11-22T11:00:00.000Z");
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
    expect(redisStore.get("yt:cursor:auto_yt_1")).toBe("2026-11-22T11:00:00.000Z");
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
    expect(redisStore.get("yt:cursor:auto_yt_1")).toBe("2026-11-22T11:30:00.000Z");
  });

  it("retries a reply that hit a 403 rate limit", async () => {
    pages = [{ items: [thread("c1", "2026-11-22T11:30:00Z")] }];
    redisStore.set("yt:cursor:auto_yt_1", "2026-11-22T11:00:00.000Z");
    insertResponse = () => ({
      status: 403,
      body: { error: { message: "slow down", errors: [{ reason: "rateLimitExceeded" }] } },
    });
    await pollYouTubeCampaigns(NOW);
    expect(mockPrisma.youTubeReplyLog.update).toHaveBeenCalledWith({
      where: { id: "log_c1" },
      data: expect.objectContaining({ status: "FAILED", attempts: 1 }),
    });
    expect(redisStore.get("yt:cursor:auto_yt_1")).toBe("2026-11-22T11:00:00.000Z");
  });

  it("drops the cached access token after a 401", async () => {
    pages = [{ items: [thread("c1", "2026-11-22T11:30:00Z")] }];
    insertResponse = () => ({ status: 401, body: { error: { message: "revoked" } } });
    const tokenCalls = () =>
      fetchMock.mock.calls.filter(([u]) => String(u).includes("oauth2.googleapis.com")).length;

    await pollYouTubeCampaigns(NOW);
    expect(tokenCalls()).toBe(1);
    redisStore.delete("yt:lastpoll:auto_yt_1");
    await pollYouTubeCampaigns(NOW);
    expect(tokenCalls()).toBe(2);
  });

  it("visits the least recently visited campaign first, so a busy video cannot starve the rest", async () => {
    vi.stubEnv("YOUTUBE_MAX_REPLIES_PER_SWEEP", "1");
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign({ id: "busy", postId: "vid_busy" }),
      campaign({ id: "older", postId: "vid_older" }),
    ]);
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

    // The busy campaign stopped at the cap and is still due, but it was visited
    // last, so the next sweep starts with the other one.
    await pollYouTubeCampaigns(new Date(NOW.getTime() + 60_000));
    expect(inserted.map((i) => i.parentId)).toEqual(["vid_busy_a", "vid_older_a"]);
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
    redisStore.delete("yt:lastpoll:auto_yt_1");
    await pollYouTubeCampaigns(NOW);

    expect(mockFirstInWindow).toHaveBeenCalledWith("yt:sweep-error:auto_yt_1", 3600);
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(1);
  });

  it("stops the sweep and exhausts the day when Google answers quotaExceeded", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign(),
      campaign({ id: "auto_yt_2", postId: "vid456" }),
    ]);
    pages = [{ items: [thread("c1", "2026-11-22T11:30:00Z")] }];
    insertResponse = () => ({
      status: 403,
      body: { error: { message: "quota", errors: [{ reason: "quotaExceeded" }] } },
    });

    const summary = await pollYouTubeCampaigns(NOW);

    expect(summary.stopped).toBe("quota_exceeded");
    expect(mockExhaustDay).toHaveBeenCalledWith(NOW);
    // The reserved row stays PENDING, so the same text goes out after the reset.
    expect(mockPrisma.youTubeReplyLog.update).not.toHaveBeenCalled();
    // The second campaign is not listed.
    const listed = fetchMock.mock.calls.filter(([u]) => String(u).includes("commentThreads"));
    expect(listed).toHaveLength(1);
  });

  it("logs the daily cap once", async () => {
    mockReserveUnits.mockResolvedValue(false);
    mockFirstCapOfDay.mockResolvedValueOnce(true).mockResolvedValue(false);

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
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign({ youtubeChannel: { ...channel, tokenError: "invalid_grant" } }),
    ]);
    await pollYouTubeCampaigns(NOW);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("warns when four pages do not reach back to the cursor", async () => {
    redisStore.set("yt:cursor:auto_yt_1", "2026-11-22T00:00:00.000Z");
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
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign({ replyContext: CONTEXT, publicReplyMessages: [] }),
    ]);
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
    expect(redisStore.get("yt:cursor:auto_yt_1")).toBe("2026-11-22T11:10:00.000Z");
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
    expect(mockReserveUnits).not.toHaveBeenCalledWith(50, expect.anything());
    // Stopped at the first comment, so the next sweep starts there again.
    expect(mockWriteReply).toHaveBeenCalledTimes(1);
    expect(redisStore.get("yt:cursor:auto_yt_1")).toBeUndefined();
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
