/**
 * The dashboard's session API on YouTube campaigns: only reply-related fields
 * can change, and the list reports reply counts instead of DM counts.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    automation: { findFirst: vi.fn(), update: vi.fn(), findMany: vi.fn() },
    dmLog: { groupBy: vi.fn() },
    linkClick: { groupBy: vi.fn() },
    youTubeReplyLog: { groupBy: vi.fn(), findMany: vi.fn() },
  },
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/auth", () => ({ getCurrentWorkspaceId: async () => "ws_1" }));
vi.mock("@/lib/workspace-access", () => ({
  getCurrentWorkspaceContext: async () => ({ workspaceId: "ws_1", role: "OWNER" }),
  canManageWorkspace: () => true,
}));

import { GET, PATCH } from "../app/api/automations/route";

const youtubeCampaign = {
  id: "auto_yt",
  workspaceId: "ws_1",
  platform: "YOUTUBE",
  name: "reel",
  keywords: [],
  matchAnyWord: true,
  youtubeChannelId: "ytch_1",
  instagramAccountId: null,
  dmMessage: null,
  publicReplyMessages: ["a", "b"],
  reportShareSlug: "slug",
};

function patch(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/automations?id=auto_yt", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPrisma.automation.findFirst.mockResolvedValue({ ...youtubeCampaign });
  mockPrisma.automation.update.mockImplementation(async ({ data }) => ({
    ...youtubeCampaign,
    ...data,
  }));
});

describe("PATCH /api/automations on a YouTube campaign", () => {
  it("pauses it", async () => {
    const res = await PATCH(patch({ isActive: false }));
    expect(res.status).toBe(200);
    expect(mockPrisma.automation.update).toHaveBeenCalledWith({
      where: { id: "auto_yt" },
      data: expect.objectContaining({ isActive: false }),
    });
  });

  it("refuses Instagram-only fields", async () => {
    const res = await PATCH(patch({ dmMessage: "hello", isActive: true }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("dmMessage");
    expect(mockPrisma.automation.update).not.toHaveBeenCalled();
  });

  it("de-duplicates replies and refuses an empty list", async () => {
    await PATCH(patch({ publicReplyMessages: [" a ", "a", "c"] }));
    expect(mockPrisma.automation.update).toHaveBeenCalledWith({
      where: { id: "auto_yt" },
      data: expect.objectContaining({
        publicReplyMessages: ["a", "c"],
        publicReplyMessage: "a",
      }),
    });

    const res = await PATCH(patch({ publicReplyMessages: ["  "] }));
    expect(res.status).toBe(400);
  });

  it("refuses turning off any-word matching without keywords", async () => {
    const res = await PATCH(patch({ matchAnyWord: false }));
    expect(res.status).toBe(400);
  });
});

describe("GET /api/automations", () => {
  it("reports YouTube replies as runs, sent and failed, with no report URL", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...youtubeCampaign,
        youtubeChannel: { title: "Apurv", channelId: "UCmine" },
        instagramAccount: null,
        trackedLinks: [],
        _count: { dmLogs: 0, youtubeReplyLogs: 7 },
      },
    ]);
    mockPrisma.dmLog.groupBy.mockResolvedValue([]);
    mockPrisma.linkClick.groupBy.mockResolvedValue([]);
    mockPrisma.youTubeReplyLog.groupBy.mockResolvedValue([
      { automationId: "auto_yt", status: "SENT", _count: { _all: 5 } },
      { automationId: "auto_yt", status: "FAILED", _count: { _all: 2 } },
    ]);
    mockPrisma.youTubeReplyLog.findMany.mockResolvedValue([
      { automationId: "auto_yt", error: "YouTube API 403 forbidden" },
    ]);

    const res = await GET(new NextRequest("http://localhost/api/automations"));
    const [row] = (await res.json()).data;
    expect(row).toMatchObject({
      runs: 7,
      lastReplyError: "YouTube API 403 forbidden",
      reportUrl: null,
      analytics: { sent: 5, failed: 2 },
    });
  });
});
