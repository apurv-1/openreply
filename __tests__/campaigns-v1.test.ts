/**
 * Internal API for the reel publisher: GET /api/v1/accounts and
 * POST /api/v1/campaigns.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { INTERNAL_HEADER, INTERNAL_TOKEN_SYMBOL } from "../lib/cloudflare/internal";
import { fakeCoordinator, resetCoordinators } from "./helpers/fake-coordinator";

const { mockPrisma, mockWithLock, store, calls } = vi.hoisted(() => {
  // The campaigns that exist, so a second request sees the first one's row.
  const store: {
    automations: Record<string, unknown>[];
    links: Record<string, unknown>[];
  } = { automations: [], links: [] };
  // Lock and read order, to show each request locks before it looks.
  const calls: string[] = [];
  const mockPrisma = {
    instagramAccount: { findUnique: vi.fn() },
    youTubeChannel: { findUnique: vi.fn() },
    automation: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    trackedLink: {
      createMany: vi.fn(),
      create: vi.fn(),
      findMany: vi.fn(),
      count: vi.fn(),
    },
  };
  const mockWithLock = vi.fn(
    async (scope: string, lock: string, fn: () => Promise<unknown>) => {
      calls.push(`lock ${scope} ${lock}`);
      try {
        return await fn();
      } finally {
        calls.push("unlock");
      }
    }
  );
  return { mockPrisma, mockWithLock, store, calls };
});

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
// withLock records the lock order; the unfinished-create markers live in an
// in-memory Coordinator.
vi.mock("@/lib/cloudflare/coordinator", async () => {
  const { fakeCoordinator } = await import("./helpers/fake-coordinator");
  return { withLock: mockWithLock, coordinator: fakeCoordinator };
});

import { GET as getAccount } from "../app/api/v1/accounts/route";
import { POST as postCampaign } from "../app/api/v1/campaigns/route";

const API_KEY = "k".repeat(40);
// The token the Worker adds to calls that arrive over the service binding.
const WORKER_TOKEN = "w".repeat(40);
const globals = globalThis as Record<symbol, unknown>;

const account = {
  id: "igacc_row_1",
  workspaceId: "ws_1",
  instagramId: "17841400000000001",
  username: "apurv",
  accessToken: "encrypted",
  tokenExpiresAt: null as Date | null,
  webhookSubscribed: true,
};

const channel = {
  id: "ytch_row_1",
  workspaceId: "ws_1",
  channelId: "UCabcdefghijklmnopqrstuv",
  title: "Apurv",
  tokenError: null as string | null,
};

function validYouTubeBody(overrides: Record<string, unknown> = {}) {
  return {
    platform: "youtube",
    externalAccountId: channel.channelId,
    postId: "dQw4w9WgXcQ",
    postUrl: "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    name: "2026-11-nvidia-streak",
    keywords: [],
    matchAnyWord: true,
    publicReplies: ["Thanks for watching.", "The sources are in the description."],
    ...overrides,
  };
}

function validInstagramBody(overrides: Record<string, unknown> = {}) {
  return {
    platform: "instagram",
    externalAccountId: account.instagramId,
    postId: "18000000000000001",
    postUrl: "https://www.instagram.com/reel/abc/",
    name: "2026-11-nvidia-streak",
    keywords: ["SOURCES", "SOURCE"],
    matchAnyWord: false,
    publicReplies: ["Sent you the links in your DMs.", "Check your DMs."],
    dmMessage: "Here are the sources. CNBC: {link}",
    linkUrl: "https://www.cnbc.com/article",
    linkLabel: "CNBC article",
    ...overrides,
  };
}

/**
 * Requests come through the Worker unless a test says otherwise: passing the
 * internal header as null leaves it off, like a request from the internet.
 */
function internalHeaders(
  headers: Record<string, string | null>
): Record<string, string> {
  const all: Record<string, string | null> = { [INTERNAL_HEADER]: WORKER_TOKEN, ...headers };
  return Object.fromEntries(
    Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== null)
  );
}

function campaignRequest(
  body: unknown,
  headers: Record<string, string | null> = { authorization: `Bearer ${API_KEY}` }
): NextRequest {
  return new NextRequest("http://openreply-web:3000/api/v1/campaigns", {
    method: "POST",
    headers: { "content-type": "application/json", ...internalHeaders(headers) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function accountRequest(
  query: string,
  headers: Record<string, string | null> = { authorization: `Bearer ${API_KEY}` }
): NextRequest {
  return new NextRequest(
    `http://openreply-web:3000/api/v1/accounts?${query}`,
    { headers: internalHeaders(headers) }
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("OPENREPLY_API_KEY", API_KEY);
  globals[INTERNAL_TOKEN_SYMBOL] = WORKER_TOKEN;
  store.automations = [];
  store.links = [];
  resetCoordinators();
  calls.length = 0;

  mockPrisma.instagramAccount.findUnique.mockImplementation(
    async ({ where }: { where: { instagramId: string } }) =>
      where.instagramId === account.instagramId ? { ...account } : null
  );
  mockPrisma.youTubeChannel.findUnique.mockImplementation(
    async ({ where }: { where: { channelId: string } }) =>
      where.channelId === channel.channelId ? { ...channel } : null
  );
  mockPrisma.automation.findFirst.mockImplementation(
    async ({
      where,
    }: {
      where: { instagramAccountId?: string; youtubeChannelId?: string; postId: string };
    }) => {
      calls.push("read");
      return store.automations.find(
        (a) =>
          (where.instagramAccountId === undefined ||
            a.instagramAccountId === where.instagramAccountId) &&
          (where.youtubeChannelId === undefined ||
            a.youtubeChannelId === where.youtubeChannelId) &&
          a.postId === where.postId
      ) ?? null;
    }
  );
  mockPrisma.automation.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => {
      // Prisma stamps both times on create; later updates move updatedAt.
      const now = new Date();
      const row = { id: `auto_${store.automations.length + 1}`, createdAt: now, updatedAt: now, ...data };
      store.automations.push(row);
      return { ...row };
    }
  );
  mockPrisma.trackedLink.createMany.mockImplementation(
    async ({ data }: { data: Record<string, unknown>[] }) => {
      store.links.push(...data.map((link, i) => ({ id: `link_${store.links.length + i + 1}`, ...link })));
      return { count: data.length };
    }
  );
  mockPrisma.trackedLink.create.mockImplementation(
    async ({ data }: { data: Record<string, unknown> }) => {
      const row = { id: `link_${store.links.length + 1}`, ...data };
      store.links.push(row);
      return row;
    }
  );
  mockPrisma.trackedLink.findMany.mockImplementation(
    async ({ where }: { where: { automationId: string } }) =>
      store.links.filter((link) => link.automationId === where.automationId)
  );
  mockPrisma.trackedLink.count.mockImplementation(
    async ({ where }: { where: { automationId: string } }) =>
      store.links.filter((link) => link.automationId === where.automationId).length
  );
  mockPrisma.automation.findMany.mockResolvedValue([]);
  mockPrisma.automation.update.mockImplementation(
    async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const row = store.automations.find((a) => a.id === where.id)!;
      Object.assign(row, data, { updatedAt: new Date(Date.now() + 60_000) });
      return { ...row };
    }
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  delete globals[INTERNAL_TOKEN_SYMBOL];
});

describe("auth", () => {
  it("refuses a missing or wrong bearer with 401", async () => {
    expect((await postCampaign(campaignRequest(validInstagramBody(), {}))).status).toBe(401);
    expect(
      (
        await postCampaign(
          campaignRequest(validInstagramBody(), { authorization: "Bearer nope" })
        )
      ).status
    ).toBe(401);
    expect((await getAccount(accountRequest("platform=instagram&externalId=1", {}))).status).toBe(401);
  });

  it("refuses a request from outside the Worker with 404 even with the right bearer", async () => {
    const outside = { authorization: `Bearer ${API_KEY}`, [INTERNAL_HEADER]: null };
    expect((await postCampaign(campaignRequest(validInstagramBody(), outside))).status).toBe(404);
    expect(
      (
        await getAccount(
          accountRequest("platform=instagram&externalId=1", {
            authorization: `Bearer ${API_KEY}`,
            [INTERNAL_HEADER]: "x".repeat(40),
          })
        )
      ).status
    ).toBe(404);
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("refuses every request with 503 when the key is unset or short", async () => {
    vi.stubEnv("OPENREPLY_API_KEY", "short");
    expect((await postCampaign(campaignRequest(validInstagramBody()))).status).toBe(503);
    vi.stubEnv("OPENREPLY_API_KEY", "");
    expect((await getAccount(accountRequest("platform=instagram&externalId=1"))).status).toBe(503);
  });
});

describe("GET /api/v1/accounts", () => {
  it("reports a connected Instagram account", async () => {
    const res = await getAccount(
      accountRequest(`platform=instagram&externalId=${account.instagramId}`)
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      connected: true,
      name: "apurv",
      tokenExpiresAt: null,
      webhookSubscribed: true,
    });
  });

  it("reports an expired token as not connected", async () => {
    mockPrisma.instagramAccount.findUnique.mockResolvedValue({
      ...account,
      tokenExpiresAt: new Date("2020-01-01T00:00:00Z"),
    });
    const res = await getAccount(
      accountRequest(`platform=instagram&externalId=${account.instagramId}`)
    );
    expect(res.status).toBe(200);
    expect((await res.json()).connected).toBe(false);
  });

  it("returns 404 {connected:false} for an unknown account", async () => {
    const res = await getAccount(accountRequest("platform=instagram&externalId=999"));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ connected: false });
  });

  it("returns 400 for a bad platform or id", async () => {
    expect((await getAccount(accountRequest("platform=tiktok&externalId=1"))).status).toBe(400);
    expect((await getAccount(accountRequest("platform=instagram&externalId=a/b"))).status).toBe(400);
    expect((await getAccount(accountRequest("platform=instagram"))).status).toBe(400);
  });

  it("reports a YouTube channel, and a token error as not connected", async () => {
    let res = await getAccount(
      accountRequest(`platform=youtube&externalId=${channel.channelId}`)
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ connected: true, name: "Apurv" });

    mockPrisma.youTubeChannel.findUnique.mockResolvedValue({
      ...channel,
      tokenError: "invalid_grant",
    });
    res = await getAccount(
      accountRequest(`platform=youtube&externalId=${channel.channelId}`)
    );
    expect(await res.json()).toEqual({ connected: false, name: "Apurv" });
  });

  it("returns 404 {connected:false} for an unknown YouTube channel", async () => {
    const res = await getAccount(accountRequest("platform=youtube&externalId=UCnone"));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ connected: false });
  });
});

describe("POST /api/v1/campaigns validation", () => {
  async function issuesFor(body: unknown) {
    const res = await postCampaign(campaignRequest(body));
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error).toBe("Invalid input");
    return json.issues as { path: string; message: string }[];
  }

  it("returns 400 for a body that is not JSON", async () => {
    const res = await postCampaign(campaignRequest("{not json"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid JSON" });
  });

  it("requires {link} in the DM when linkUrl is set, and only then", async () => {
    expect(
      await issuesFor(validInstagramBody({ dmMessage: "No placeholder here" }))
    ).toContainEqual(expect.objectContaining({ path: "dmMessage" }));
    expect(
      await issuesFor(
        validInstagramBody({ linkUrl: undefined, linkLabel: undefined })
      )
    ).toContainEqual(expect.objectContaining({ path: "dmMessage" }));
  });

  it("requires linkLabel with linkUrl", async () => {
    expect(
      await issuesFor(validInstagramBody({ linkLabel: undefined }))
    ).toContainEqual(expect.objectContaining({ path: "linkLabel" }));
  });

  it("refuses a linkLabel over 20 characters and a non-https link", async () => {
    expect(
      await issuesFor(validInstagramBody({ linkLabel: "x".repeat(21) }))
    ).toContainEqual(expect.objectContaining({ path: "linkLabel" }));
    expect(
      await issuesFor(validInstagramBody({ linkUrl: "http://example.com" }))
    ).toContainEqual(expect.objectContaining({ path: "linkUrl" }));
  });

  it("refuses a postUrl that is not https, since the dashboard renders it as a link", async () => {
    for (const postUrl of ["javascript:alert(1)", "http://www.youtube.com/shorts/x"]) {
      expect(await issuesFor(validYouTubeBody({ postUrl }))).toContainEqual(
        expect.objectContaining({ path: "postUrl" })
      );
    }
  });

  it("caps replies at 100, each at 300 characters", async () => {
    const many = Array.from({ length: 101 }, (_, i) => `Reply number ${i}.`);
    expect(
      await issuesFor(validInstagramBody({ publicReplies: many }))
    ).toContainEqual(expect.objectContaining({ path: "publicReplies" }));
    expect(
      await issuesFor(validInstagramBody({ publicReplies: ["x".repeat(301)] }))
    ).toContainEqual(expect.objectContaining({ path: "publicReplies.0" }));
    expect(
      await issuesFor(validInstagramBody({ publicReplies: [] }))
    ).toContainEqual(expect.objectContaining({ path: "publicReplies" }));
  });

  it("needs a replyContext or replies to rotate through", async () => {
    expect(
      await issuesFor(validYouTubeBody({ publicReplies: undefined }))
    ).toContainEqual(expect.objectContaining({ path: "replyContext" }));
    expect(
      await issuesFor(
        validYouTubeBody({ publicReplies: undefined, replyContext: "x".repeat(6001) })
      )
    ).toContainEqual(expect.objectContaining({ path: "replyContext" }));
  });

  it("refuses Instagram-only fields on a YouTube body", async () => {
    const issues = await issuesFor({
      platform: "youtube",
      externalAccountId: "UCabc",
      postId: "dQw4w9WgXcQ",
      name: "reel",
      keywords: [],
      matchAnyWord: true,
      publicReplies: ["Thanks for watching."],
      dmMessage: "hi",
    });
    expect(issues.length).toBeGreaterThan(0);
  });

  it("requires keywords unless matchAnyWord is set", async () => {
    expect(
      await issuesFor(validInstagramBody({ keywords: [], matchAnyWord: false }))
    ).toContainEqual(expect.objectContaining({ path: "keywords" }));
  });

  it("refuses unknown fields and ids with slashes", async () => {
    expect((await issuesFor(validInstagramBody({ extra: 1 }))).length).toBeGreaterThan(0);
    expect(
      await issuesFor(validInstagramBody({ postId: "../x" }))
    ).toContainEqual(expect.objectContaining({ path: "postId" }));
  });
});

describe("POST /api/v1/campaigns", () => {
  it("returns 404 for an unknown or disconnected account", async () => {
    let res = await postCampaign(
      campaignRequest(validInstagramBody({ externalAccountId: "999" }))
    );
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Account not connected" });

    mockPrisma.instagramAccount.findUnique.mockResolvedValue({
      ...account,
      accessToken: "",
    });
    res = await postCampaign(campaignRequest(validInstagramBody()));
    expect(res.status).toBe(404);
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("creates once, then returns the same campaign with 200", async () => {
    const first = await postCampaign(campaignRequest(validInstagramBody()));
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ id: "auto_1", created: true, warnings: [] });

    const second = await postCampaign(
      campaignRequest(validInstagramBody({ name: "a different name" }))
    );
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ id: "auto_1", created: false, warnings: [] });

    expect(mockPrisma.automation.create).toHaveBeenCalledTimes(1);
    // Each request took the per-post lock before looking.
    const lock = `lock campaign:instagram:${account.id}:18000000000000001 create`;
    expect(calls).toEqual([lock, "read", "unlock", lock, "read", "unlock"]);
  });

  it("stores the campaign the way the dashboard does", async () => {
    await postCampaign(
      campaignRequest(
        validInstagramBody({
          publicReplies: ["  Sent.  ", "Sent.", "Check your DMs."],
          openingDm: { message: "Tap below for the links.", button: "Send links" },
        })
      )
    );

    const { data } = mockPrisma.automation.create.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      workspaceId: "ws_1",
      instagramAccountId: account.id,
      name: "2026-11-nvidia-streak",
      postId: "18000000000000001",
      postUrl: "https://www.instagram.com/reel/abc/",
      pendingNextReel: false,
      matchAnyPost: false,
      keywords: ["SOURCES", "SOURCE"],
      matchAnyWord: false,
      dmMessage: "Here are the sources. CNBC: {link}",
      linkButtonLabel: "CNBC article",
      openingDmEnabled: true,
      openingDmMessage: "Tap below for the links.",
      openingDmButtonLabel: "Send links",
      requireFollow: false,
      publicReplyEnabled: true,
      // Trimmed and de-duplicated, first occurrence first.
      publicReplyMessages: ["Sent.", "Check your DMs."],
      publicReplyMessage: "Sent.",
      // Created switched off, and switched on once its link exists.
      isActive: false,
      wholeWordMatch: true,
    });
    expect(data.trackedLinks).toBeUndefined();
    expect(mockPrisma.trackedLink.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          workspaceId: "ws_1",
          automationId: "auto_1",
          label: "Primary campaign link",
          destinationUrl: "https://www.cnbc.com/article",
        }),
      ],
    });
    expect(mockPrisma.automation.update).toHaveBeenCalledWith({
      where: { id: "auto_1" },
      data: { isActive: true },
    });
    expect(mockPrisma.trackedLink.createMany.mock.invocationCallOrder[0]).toBeLessThan(
      mockPrisma.automation.update.mock.invocationCallOrder[0]
    );
    expect(store.automations[0].isActive).toBe(true);
  });

  it("returns the campaign with the links it read back", async () => {
    const { createInstagramCampaign, v1ToInstagramInput } = await import(
      "../lib/campaigns/create"
    );
    const { v1CampaignSchema } = await import("../lib/campaigns/schema");
    const body = v1CampaignSchema.parse(validInstagramBody());
    if (body.platform !== "instagram") throw new Error("expected an Instagram body");

    const automation = await createInstagramCampaign(mockPrisma as never, {
      workspaceId: "ws_1",
      instagramAccountId: account.id,
      input: v1ToInstagramInput(body),
    });

    expect(automation).toMatchObject({ id: "auto_1", isActive: true });
    expect(automation.trackedLinks).toEqual([
      expect.objectContaining({ automationId: "auto_1", destinationUrl: "https://www.cnbc.com/article" }),
    ]);
    expect(mockPrisma.trackedLink.findMany).toHaveBeenCalledWith({
      where: { automationId: "auto_1" },
      orderBy: { createdAt: "asc" },
    });
  });

  const markers = () => fakeCoordinator("campaign-create");
  // The unfinished-create marker lives an hour.
  const HOUR = 60 * 60_000;

  /** A row left switched off by a create that was cut off, or paused by hand. */
  function pausedRow(opts: { marked: boolean; createdDaysAgo?: number; pausedByHand?: boolean }) {
    const createdAt = new Date(Date.now() - (opts.createdDaysAgo ?? 0) * 24 * 60 * 60_000);
    store.automations.push({
      id: "auto_1",
      instagramAccountId: account.id,
      postId: "18000000000000001",
      isActive: false,
      replyContext: null,
      createdAt,
      // A cut-off create was never updated; pausing by hand updates the row.
      updatedAt: opts.pausedByHand ? new Date(createdAt.getTime() + 5 * 60_000) : createdAt,
    });
    if (opts.marked) void markers().put("unfinished:auto_1", "1", HOUR);
  }

  it("marks an active create as unfinished until it is switched on", async () => {
    let markedDuringLinks: string | null = null;
    mockPrisma.trackedLink.createMany.mockImplementationOnce(async () => {
      markedDuringLinks = await markers().get("unfinished:auto_1");
      return { count: 1 };
    });

    await postCampaign(campaignRequest(validInstagramBody()));

    expect(markedDuringLinks).toBe("1");
    expect(markers().put).toHaveBeenCalledWith("unfinished:auto_1", "1", HOUR);
    // Cleared once the campaign is on.
    expect(await markers().get("unfinished:auto_1")).toBeNull();
    expect(markers().delete.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockPrisma.automation.update.mock.invocationCallOrder[0]
    );
  });

  it("never marks a campaign created switched off", async () => {
    const { createInstagramCampaign, v1ToInstagramInput } = await import(
      "../lib/campaigns/create"
    );
    const { v1CampaignSchema } = await import("../lib/campaigns/schema");
    const body = v1CampaignSchema.parse(validInstagramBody());
    if (body.platform !== "instagram") throw new Error("expected an Instagram body");

    const automation = await createInstagramCampaign(mockPrisma as never, {
      workspaceId: "ws_1",
      instagramAccountId: account.id,
      input: { ...v1ToInstagramInput(body), isActive: false },
    });

    expect(automation.isActive).toBe(false);
    expect(markers().put).not.toHaveBeenCalled();
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
    // Its links are still written.
    expect(automation.trackedLinks).toHaveLength(1);
  });

  it("finishes a marked create that was cut off before its link, on the retry", async () => {
    pausedRow({ marked: true });

    const res = await postCampaign(campaignRequest(validInstagramBody()));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: "auto_1", created: false });
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
    expect(mockPrisma.trackedLink.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: "ws_1",
        automationId: "auto_1",
        label: "Primary campaign link",
        destinationUrl: "https://www.cnbc.com/article",
      }),
    });
    expect(store.automations[0].isActive).toBe(true);
    expect(await markers().get("unfinished:auto_1")).toBeNull();
  });

  it("switches on a marked create that already has its link, without a second link", async () => {
    pausedRow({ marked: true });
    store.links.push({ id: "link_1", automationId: "auto_1" });

    const res = await postCampaign(campaignRequest(validInstagramBody()));

    expect(res.status).toBe(200);
    expect(mockPrisma.trackedLink.create).not.toHaveBeenCalled();
    expect(store.links).toHaveLength(1);
    expect(store.automations[0].isActive).toBe(true);
  });

  it("switches on a marked create when the request has no link", async () => {
    pausedRow({ marked: true });

    await postCampaign(
      campaignRequest(
        validInstagramBody({ dmMessage: "Here are the sources.", linkUrl: undefined, linkLabel: undefined })
      )
    );

    expect(mockPrisma.trackedLink.count).not.toHaveBeenCalled();
    expect(mockPrisma.trackedLink.create).not.toHaveBeenCalled();
    expect(store.automations[0].isActive).toBe(true);
  });

  it("leaves an unmarked paused campaign alone, however new it is", async () => {
    for (const createdDaysAgo of [0, 30]) {
      store.automations = [];
      pausedRow({ marked: false, createdDaysAgo });

      const res = await postCampaign(campaignRequest(validInstagramBody()));

      expect(res.status).toBe(200);
      expect(store.automations[0].isActive).toBe(false);
    }
    expect(mockPrisma.trackedLink.count).not.toHaveBeenCalled();
    expect(mockPrisma.trackedLink.create).not.toHaveBeenCalled();
    expect(mockPrisma.automation.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { isActive: true } })
    );
  });

  // The marker delete is best-effort; a hand-paused row is still left alone,
  // because pausing it updated the row.
  it("keeps a campaign paused by hand off when its marker could not be cleared", async () => {
    markers().delete.mockRejectedValueOnce(new Error("Durable Object reset"));
    await postCampaign(campaignRequest(validInstagramBody()));
    // The owner pauses it in the dashboard, which updates the row.
    store.automations[0].isActive = false;
    store.automations[0].updatedAt = new Date(Date.now() + 120_000);

    await postCampaign(campaignRequest(validInstagramBody()));

    expect(store.automations[0].isActive).toBe(false);
  });

  it("leaves a paused-by-hand campaign alone even while its marker is still there", async () => {
    pausedRow({ marked: true, pausedByHand: true });

    await postCampaign(campaignRequest(validInstagramBody()));

    expect(mockPrisma.trackedLink.create).not.toHaveBeenCalled();
    expect(store.automations[0].isActive).toBe(false);
  });

  it("leaves an active campaign alone even if a marker is left over", async () => {
    pausedRow({ marked: true });
    store.automations[0].isActive = true;

    await postCampaign(campaignRequest(validInstagramBody()));

    expect(markers().get).not.toHaveBeenCalled();
    expect(mockPrisma.trackedLink.create).not.toHaveBeenCalled();
  });

  it("stores the reel's own follow prompt with the follow gate", async () => {
    await postCampaign(
      campaignRequest(
        validInstagramBody({
          requireFollow: true,
          followPrompt: { message: "Follow first, then tap below.", button: "I'm following" },
        })
      )
    );
    const { data } = mockPrisma.automation.create.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      requireFollow: true,
      followPromptMessage: "Follow first, then tap below.",
      followPromptButtonLabel: "I'm following",
    });
  });

  it("leaves the prompt to the generic default when a gated campaign sends none", async () => {
    await postCampaign(campaignRequest(validInstagramBody({ requireFollow: true })));
    const { data } = mockPrisma.automation.create.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      requireFollow: true,
      followPromptMessage: null,
      followPromptButtonLabel: null,
    });
  });

  it("refuses a follow prompt without the follow gate", async () => {
    const res = await postCampaign(
      campaignRequest(
        validInstagramBody({ followPrompt: { message: "Follow first.", button: "Done" } })
      )
    );
    expect(res.status).toBe(400);
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });

  it("creates no tracked link when there is no linkUrl", async () => {
    await postCampaign(
      campaignRequest(
        validInstagramBody({
          dmMessage: "Here are the sources.",
          linkUrl: undefined,
          linkLabel: undefined,
          keywords: ["x"],
          matchAnyWord: true,
        })
      )
    );
    const { data } = mockPrisma.automation.create.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(data.trackedLinks).toBeUndefined();
    expect(mockPrisma.trackedLink.createMany).not.toHaveBeenCalled();
    // Any-word campaigns store no keywords, as in the dashboard.
    expect(data.keywords).toEqual([]);
  });

  it("warns about any-post and next-reel campaigns on the same account", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { name: "Evergreen", matchAnyPost: true, pendingNextReel: false },
      { name: "Next one", matchAnyPost: false, pendingNextReel: true },
    ]);

    const res = await postCampaign(campaignRequest(validInstagramBody()));
    expect(res.status).toBe(201);
    const { warnings } = await res.json();
    expect(warnings).toEqual([
      'Active campaign "Evergreen" matches comments on any post, so a matching comment on this reel can get two replies and two DMs.',
      'Campaign "Next one" is waiting for the next reel, so attach-next-reel may bind it to this reel as well.',
    ]);
    expect(mockPrisma.automation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          instagramAccountId: account.id,
          isActive: true,
          id: { not: "auto_1" },
        }),
      })
    );
  });

  it("creates a YouTube campaign once, then returns it with 200", async () => {
    const first = await postCampaign(campaignRequest(validYouTubeBody()));
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ id: "auto_1", created: true, warnings: [] });

    const { data } = mockPrisma.automation.create.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      platform: "YOUTUBE",
      workspaceId: "ws_1",
      youtubeChannelId: channel.id,
      postId: "dQw4w9WgXcQ",
      postUrl: "https://www.youtube.com/shorts/dQw4w9WgXcQ",
      dmMessage: null,
      matchAnyWord: true,
      keywords: [],
      publicReplyEnabled: true,
      publicReplyMessages: ["Thanks for watching.", "The sources are in the description."],
      publicReplyMessage: "Thanks for watching.",
      pendingNextReel: false,
      matchAnyPost: false,
      reportShareEnabled: false,
      isActive: true,
    });
    expect(data.instagramAccountId).toBeUndefined();

    const second = await postCampaign(campaignRequest(validYouTubeBody()));
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ id: "auto_1", created: false, warnings: [] });
    expect(mockPrisma.automation.create).toHaveBeenCalledTimes(1);

    const lock = `lock campaign:youtube:${channel.id}:dQw4w9WgXcQ create`;
    expect(calls).toEqual([lock, "read", "unlock", lock, "read", "unlock"]);
    // YouTube has no any-post campaigns, so no overlap query runs.
    expect(mockPrisma.automation.findMany).not.toHaveBeenCalled();
  });

  it("stores a replyContext without canned replies, and keeps it current", async () => {
    const body = validYouTubeBody({
      publicReplies: undefined,
      replyContext: "The board voted Jensen Huang back.",
    });
    const first = await postCampaign(campaignRequest(body));
    expect(first.status).toBe(201);
    const { data } = mockPrisma.automation.create.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({
      publicReplyMessages: [],
      publicReplyMessage: null,
      replyContext: "The board voted Jensen Huang back.",
    });

    // The same context changes nothing.
    await postCampaign(campaignRequest(body));
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();

    // A newer context replaces the stored one on the existing campaign.
    const again = await postCampaign(
      campaignRequest({ ...body, replyContext: "The board voted him back on 23 Nov." })
    );
    expect(await again.json()).toEqual({ id: "auto_1", created: false, warnings: [] });
    expect(mockPrisma.automation.update).toHaveBeenCalledWith({
      where: { id: "auto_1" },
      data: { replyContext: "The board voted him back on 23 Nov." },
    });
    expect(mockPrisma.automation.create).toHaveBeenCalledTimes(1);
  });

  it("stores an Instagram replyContext and keeps it current", async () => {
    const body = validInstagramBody({ publicReplies: undefined, replyContext: "Context A." });
    await postCampaign(campaignRequest(body));
    const { data } = mockPrisma.automation.create.mock.calls[0][0] as {
      data: Record<string, unknown>;
    };
    expect(data).toMatchObject({ publicReplyMessages: [], replyContext: "Context A." });

    await postCampaign(campaignRequest({ ...body, replyContext: "Context B." }));
    expect(mockPrisma.automation.update).toHaveBeenCalledWith({
      where: { id: "auto_1" },
      data: { replyContext: "Context B." },
    });
  });

  it("returns 404 for an unknown or disconnected YouTube channel", async () => {
    let res = await postCampaign(
      campaignRequest(validYouTubeBody({ externalAccountId: "UCnone" }))
    );
    expect(res.status).toBe(404);

    mockPrisma.youTubeChannel.findUnique.mockResolvedValue({
      ...channel,
      tokenError: "invalid_grant",
    });
    res = await postCampaign(campaignRequest(validYouTubeBody()));
    expect(res.status).toBe(404);
    expect(mockPrisma.automation.create).not.toHaveBeenCalled();
  });
});
