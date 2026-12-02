import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const {
  mockPrisma,
  mockSendPrivateReply,
  mockSendPrivateReplyWithLinkButton,
  mockSendPrivateReplyWithButton,
  mockGetUserFollowStatus,
  mockSendDirectMessageWithButton,
  mockSendDirectMessage,
  mockSendDirectMessageWithLinkButton,
  mockDecryptToken,
  mockMatchKeywords,
  mockReserveDMSlot,
  mockEnqueueDm,
  mockReserveWorkspaceDMSend,
  mockReleaseWorkspaceDMReservation,
  mockSendCommentReply,
  mockReserveInstagramPublicReply,
  mockWriteReply,
} = vi.hoisted(() => ({
  mockPrisma: {
    automation: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
    },
    dmLog: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
    instagramAccount: {
      findUnique: vi.fn(),
    },
    instagramReplyLog: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    operationalEvent: {
      create: vi.fn(),
    },
  },
  mockSendPrivateReply: vi.fn(),
  mockSendPrivateReplyWithLinkButton: vi.fn(),
  mockSendPrivateReplyWithButton: vi.fn(),
  mockGetUserFollowStatus: vi.fn(),
  mockSendDirectMessageWithButton: vi.fn(),
  mockSendDirectMessage: vi.fn(),
  mockSendDirectMessageWithLinkButton: vi.fn(),
  mockDecryptToken: vi.fn(),
  mockMatchKeywords: vi.fn(),
  mockReserveDMSlot: vi.fn(),
  mockEnqueueDm: vi.fn(),
  mockReserveWorkspaceDMSend: vi.fn(),
  mockReleaseWorkspaceDMReservation: vi.fn(),
  mockSendCommentReply: vi.fn(),
  mockReserveInstagramPublicReply: vi.fn(),
  mockWriteReply: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/meta/client", () => ({
  sendPrivateReply: mockSendPrivateReply,
  sendPrivateReplyWithLinkButton: mockSendPrivateReplyWithLinkButton,
  sendPrivateReplyWithButton: mockSendPrivateReplyWithButton,
  getUserFollowStatus: mockGetUserFollowStatus,
  sendDirectMessageWithButton: mockSendDirectMessageWithButton,
  sendDirectMessage: mockSendDirectMessage,
  sendDirectMessageWithLinkButton: mockSendDirectMessageWithLinkButton,
  sendCommentReply: mockSendCommentReply,
  MetaApiError: class MetaApiError extends Error {
    code: number;
    constructor(
      code: number,
      _subcode: number | undefined,
      _fbTraceId: string | undefined,
      message: string
    ) {
      super(message);
      this.code = code;
      this.name = "MetaApiError";
    }
  },
}));

vi.mock("@/lib/meta/oauth", () => ({
  decryptToken: mockDecryptToken,
}));

vi.mock("@/lib/utils/keyword-matcher", () => ({
  matchKeywords: mockMatchKeywords,
}));

vi.mock("@/lib/utils/rate-limiter", () => ({
  reserveDMSlot: mockReserveDMSlot,
}));

vi.mock("@/lib/billing/usage", () => ({
  reserveWorkspaceDMSend: mockReserveWorkspaceDMSend,
  releaseWorkspaceDMReservation: mockReleaseWorkspaceDMReservation,
}));

vi.mock("@/lib/campaigns/reply-rotation", () => ({
  reserveInstagramPublicReply: mockReserveInstagramPublicReply,
}));

vi.mock("@/lib/replies/writer", () => ({ writeReply: mockWriteReply }));

// The send markers (lib/queue/send-once.ts) live in an in-memory Coordinator.
vi.mock("@/lib/cloudflare/env", async () =>
  (await import("./helpers/fake-coordinator")).fakeEnvModule()
);

vi.mock("@/lib/queue/client", () => ({
  enqueueDm: mockEnqueueDm,
}));

import { processDmJob, recordDmJobFailure } from "../lib/queue/dm-worker";
import { ContinueLater } from "../lib/cloudflare/budget";
import { fakeCoordinator, resetCoordinators } from "./helpers/fake-coordinator";
import { UNKNOWN_OUTCOME } from "../lib/queue/send-once";
import { MetaApiError } from "@/lib/meta/client";
import {
  DEFAULT_FOLLOW_BUTTON,
  DEFAULT_FOLLOW_PROMPT,
  FOLLOW_RECHECK_MESSAGE,
} from "../lib/campaigns/follow-gate";

const usagePeriodStart = new Date("2026-05-01T00:00:00.000Z");

const mockAutomation = {
  id: "auto_789",
  workspaceId: "workspace_123",
  platform: "INSTAGRAM",
  instagramAccountId: "ig_account_row_1",
  postId: "media_101",
  keywords: ["LINK", "PRICE"],
  dmMessage: "Hey {username}! Here is the link: https://example.com",
  isActive: true,
  wholeWordMatch: true,
  matchAnyPost: false,
  matchAnyWord: false,
  openingDmEnabled: false,
  openingDmMessage: null,
  openingDmButtonLabel: null,
  linkButtonLabel: null,
  publicReplyEnabled: false,
  publicReplyMessage: null,
  publicReplyMessages: [],
  instagramAccount: {
    id: "ig_account_row_1",
    instagramId: "ig_456",
    accessToken: "encrypted_token_abc",
  },
  workspace: {
    id: "workspace_123",
  },
  trackedLinks: [],
};

const mockJobData = {
  instagramAccountId: "ig_456",
  commentId: "comment_555",
  commentText: "I want the LINK!",
  commenterId: "commenter_999",
  commenterName: "commenter_user",
  mediaId: "media_101",
};

type TestJob = {
  name?: string;
  data: typeof mockJobData | Record<string, unknown>;
  id: string;
  attemptsMade: number;
};

/** Runs a job the way lib/queue/runner.ts does: id, { name, data }, attemptsMade. */
function getProcessor(): (job: TestJob) => Promise<void> {
  return (job) =>
    processDmJob(
      job.id,
      { name: job.name ?? "process-comment", data: job.data } as Parameters<
        typeof processDmJob
      >[1],
      job.attemptsMade
    );
}

function createMockJob(data = mockJobData) {
  return {
    data,
    id: "job_001",
    attemptsMade: 0,
  };
}

function createMockPostbackJob(
  data: Record<string, unknown> = {
    instagramAccountId: "ig_456",
    userId: "commenter_999",
    payload: "reveal:auto_789",
  }
) {
  return {
    name: "process-postback",
    data,
    id: "postback_job_001",
    attemptsMade: 0,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetCoordinators();

  mockPrisma.automation.findMany.mockResolvedValue([mockAutomation]);
  mockPrisma.automation.findFirst.mockResolvedValue(null);
  mockPrisma.dmLog.findUnique.mockResolvedValue(null);
  mockPrisma.dmLog.create.mockResolvedValue({});
  mockPrisma.dmLog.findFirst.mockResolvedValue({
    commenterName: "commenter_user",
  });
  mockPrisma.dmLog.upsert.mockResolvedValue({});
  mockPrisma.dmLog.update.mockResolvedValue({});
  mockPrisma.instagramAccount.findUnique.mockResolvedValue({
    workspaceId: "workspace_123",
  });
  mockPrisma.operationalEvent.create.mockResolvedValue({});
  mockPrisma.instagramReplyLog.findUnique.mockResolvedValue(null);
  mockPrisma.instagramReplyLog.create.mockResolvedValue({});
  mockPrisma.instagramReplyLog.update.mockResolvedValue({});
  mockDecryptToken.mockReturnValue("decrypted_token");
  mockMatchKeywords.mockReturnValue({ matched: true, matchedKeyword: "LINK" });
  mockReserveWorkspaceDMSend.mockResolvedValue({
    allowed: true,
    reserved: true,
    remaining: 100,
    limit: 2000,
    periodStart: usagePeriodStart,
  });
  mockReserveDMSlot.mockResolvedValue({
    allowed: true,
    currentCount: 11,
    remainingDMs: 179,
    shouldRequeue: false,
    requeueDelayMs: 0,
    shouldSkip: false,
    reserved: true,
  });
  mockReleaseWorkspaceDMReservation.mockResolvedValue({ count: 1 });
  mockSendPrivateReply.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_001",
  });
  mockSendPrivateReplyWithLinkButton.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_002",
  });
  mockSendPrivateReplyWithButton.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_003",
  });
  mockSendDirectMessageWithButton.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_004",
  });
  mockSendDirectMessage.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_005",
  });
  mockSendDirectMessageWithLinkButton.mockResolvedValue({
    recipient_id: "commenter_999",
    message_id: "msg_006",
  });
  mockGetUserFollowStatus.mockResolvedValue(true);
  mockSendCommentReply.mockResolvedValue({ id: "reply_001" });
  mockReserveInstagramPublicReply.mockResolvedValue("Sent, {username}!");
});

describe("DM Worker — Full Pipeline", () => {
  it("never acts on a row without an Instagram account or a DM", async () => {
    // The where clause already filters on platform; this covers a row that
    // reaches the loop anyway.
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        platform: "YOUTUBE",
        instagramAccountId: null,
        instagramAccount: null,
        dmMessage: null,
      },
    ]);
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockPrisma.dmLog.findUnique).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockSendCommentReply).not.toHaveBeenCalled();
  });

  it("should send a private reply for a matching comment", async () => {
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockPrisma.automation.findMany).toHaveBeenCalledWith({
      where: {
        OR: [{ postId: "media_101" }, { matchAnyPost: true }],
        // YouTube campaigns are never selected for an Instagram comment.
        platform: "INSTAGRAM",
        isActive: true,
        instagramAccount: { instagramId: "ig_456" },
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
    expect(mockMatchKeywords).toHaveBeenCalledWith(
      "I want the LINK!",
      ["LINK", "PRICE"],
      true
    );
    expect(mockReserveWorkspaceDMSend).toHaveBeenCalledWith("workspace_123");
    expect(mockReserveDMSlot).toHaveBeenCalledWith("ig_456", 0);
    expect(mockDecryptToken).toHaveBeenCalledWith("encrypted_token_abc");
    expect(mockSendPrivateReply).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Here is the link: https://example.com"
    );
    expect(mockReleaseWorkspaceDMReservation).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith({
      where: {
        automationId_commentId: {
          automationId: "auto_789",
          commentId: "comment_555",
        },
      },
      data: expect.objectContaining({ status: "SENT" }),
    });
  });

  it("should skip when no automations match the media", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.upsert).not.toHaveBeenCalled();
  });

  it("should skip when keywords do not match", async () => {
    mockMatchKeywords.mockReturnValue({ matched: false, matchedKeyword: null });
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("should skip duplicate comments already sent", async () => {
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_log",
      status: "SENT",
    });
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("should skip when monthly plan limit is reached", async () => {
    mockReserveWorkspaceDMSend.mockResolvedValue({
      allowed: false,
      reserved: false,
      remaining: 0,
      limit: 100,
      periodStart: usagePeriodStart,
    });

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockReserveDMSlot).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SKIPPED_PLAN_LIMIT" }),
      })
    );
  });

  it("should requeue and release monthly usage when rate limited", async () => {
    mockReserveDMSlot.mockResolvedValue({
      allowed: false,
      currentCount: 190,
      remainingDMs: 0,
      shouldRequeue: true,
      requeueDelayMs: 1800000,
      shouldSkip: false,
      reserved: false,
    });

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledWith(
      "workspace_123",
      usagePeriodStart
    );
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockEnqueueDm).toHaveBeenCalledWith(
      {
        name: "process-comment",
        data: expect.objectContaining({
          commentId: "comment_555",
          requeueAttempt: 1,
        }),
      },
      {
        id: "comment_ig_456_comment_555_retry_1",
        delayMs: 1800000,
      }
    );
  });

  it("should skip with SKIPPED_RATE_LIMIT after max requeue attempts", async () => {
    mockReserveDMSlot.mockResolvedValue({
      allowed: false,
      currentCount: 190,
      remainingDMs: 0,
      shouldRequeue: false,
      requeueDelayMs: 0,
      shouldSkip: true,
      reserved: false,
    });

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledWith(
      "workspace_123",
      usagePeriodStart
    );
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SKIPPED_RATE_LIMIT" }),
      })
    );
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("should log FAILED, release usage, and re-throw when private reply sending fails", async () => {
    const error = new Error("API Error");
    mockSendPrivateReply.mockRejectedValue(error);

    const processor = getProcessor();

    await expect(processor(createMockJob())).rejects.toThrow("API Error");
    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledWith(
      "workspace_123",
      usagePeriodStart
    );
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith({
      where: {
        automationId_commentId: {
          automationId: "auto_789",
          commentId: "comment_555",
        },
      },
      data: expect.objectContaining({
        status: "FAILED",
        errorMessage: "API Error",
      }),
    });
  });

  it("should handle missing access token", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        instagramAccount: {
          ...mockAutomation.instagramAccount,
          accessToken: null,
        },
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockPrisma.dmLog.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          status: "FAILED",
          errorMessage: "No Instagram access token available",
        }),
      })
    );
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("should use 'there' when commenter name is not available", async () => {
    const processor = getProcessor();
    const jobDataWithoutName = {
      instagramAccountId: mockJobData.instagramAccountId,
      commentId: mockJobData.commentId,
      commentText: mockJobData.commentText,
      commenterId: mockJobData.commenterId,
      mediaId: mockJobData.mediaId,
    };

    await processor(createMockJob(jobDataWithoutName as typeof mockJobData));

    expect(mockSendPrivateReply).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey there! Here is the link: https://example.com"
    );
  });

  it("should deliver tracked links as web_url buttons (one or two)", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        dmMessage: "Hey {username}! Here is the offer: {link}",
        linkButtonLabel: "Get offer",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Primary campaign link",
            destinationUrl: "https://example.com",
          },
          {
            slug: "def456",
            label: "Book a call",
            destinationUrl: "https://example.com/book",
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    // Primary button title comes from linkButtonLabel; the second from its
    // own stored label. Both point at their tracked /r/<slug> URLs.
    expect(mockSendPrivateReplyWithLinkButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Here is the offer:",
      [
        { title: "Get offer", url: "http://localhost:3000/r/abc123" },
        { title: "Book a call", url: "http://localhost:3000/r/def456" },
      ]
    );
  });

  it("should send a follow-gate prompt when a non-follower comments", async () => {
    mockGetUserFollowStatus.mockResolvedValue(false); // not following yet
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        requireFollow: true,
        followPromptMessage: "Follow me first {username}, then tap 👇",
        followPromptButtonLabel: "I'm following ✅",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Primary campaign link",
            destinationUrl: "https://example.com",
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    // The follow prompt goes out with a `followcheck:` postback button; the
    // link is NOT delivered yet.
    expect(mockSendPrivateReplyWithButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Follow me first commenter_user, then tap 👇",
      "I'm following ✅",
      "followcheck:auto_789"
    );
    expect(mockSendPrivateReplyWithLinkButton).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("should skip the prompt and send the link when the commenter already follows", async () => {
    mockGetUserFollowStatus.mockResolvedValue(true); // already following
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        requireFollow: true,
        followPromptMessage: "Follow me first, then tap 👇",
        followPromptButtonLabel: "I'm following ✅",
        dmMessage: "Hey {username}! Here is the offer: {link}",
        linkButtonLabel: "Get offer",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Primary campaign link",
            destinationUrl: "https://example.com",
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    // Confirmed follower: no prompt, link delivered right away.
    expect(mockSendPrivateReplyWithButton).not.toHaveBeenCalled();
    expect(mockSendPrivateReplyWithLinkButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user! Here is the offer:",
      [{ title: "Get offer", url: "http://localhost:3000/r/abc123" }]
    );
  });

  it("should send the opening DM first (routing to the follow check) when both opening DM and follow-gate are on", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        openingDmEnabled: true,
        openingDmMessage: "Hey {username}, welcome!",
        openingDmButtonLabel: "Get the link",
        requireFollow: true,
        followPromptButtonLabel: "I'm following ✅",
        trackedLinks: [
          {
            slug: "abc123",
            label: "Primary campaign link",
            destinationUrl: "https://example.com",
          },
        ],
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    // Opening DM goes out first; its button routes into the follow check.
    expect(mockSendPrivateReplyWithButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "comment_555",
      "Hey commenter_user, welcome!",
      "Get the link",
      "followcheck:auto_789"
    );
    // Follow status is verified on the tap, not at comment time.
    expect(mockGetUserFollowStatus).not.toHaveBeenCalled();
    expect(mockSendPrivateReplyWithLinkButton).not.toHaveBeenCalled();
  });

  it("should deliver the next DM from a read fallback when no button tap has sent it yet", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      trackedLinks: [],
    });

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "reveal:auto_789",
        fallback: true,
      })
    );

    expect(mockPrisma.dmLog.findUnique).toHaveBeenCalledWith({
      where: {
        automationId_commentId: {
          automationId: "auto_789",
          commentId: "reveal:commenter_999",
        },
      },
    });
    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
  });

  it("should not deliver a read fallback when the button tap already sent the reveal", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      trackedLinks: [],
    });
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_reveal",
      status: "SENT",
    });

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "reveal:auto_789",
        fallback: true,
      })
    );

    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("should not let a read fallback bypass the follow gate", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      requireFollow: true,
      trackedLinks: [],
    });
    mockGetUserFollowStatus.mockResolvedValue(false); // still not following

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "reveal:auto_789",
        fallback: true,
      })
    );

    // Non-follower on a read fallback: no link, and no re-prompt spam either.
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(mockSendDirectMessageWithButton).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("should tell a tapper who still does not follow, and keep the link back", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      requireFollow: true,
      followPromptMessage: "Follow me first, then tap below.",
      followPromptButtonLabel: "I'm following",
      trackedLinks: [],
    });
    mockGetUserFollowStatus.mockResolvedValue(false);

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "followcheck:auto_789",
      })
    );

    // Not the first prompt again: the recheck says they have not followed yet.
    expect(mockSendDirectMessageWithButton).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      FOLLOW_RECHECK_MESSAGE,
      "I'm following",
      "followcheck:auto_789"
    );
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("should use the generic prompt when a gated campaign has none of its own", async () => {
    mockGetUserFollowStatus.mockResolvedValue(false);
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        requireFollow: true,
        followPromptMessage: null,
        followPromptButtonLabel: null,
      },
    ]);

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockSendPrivateReplyWithButton).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      DEFAULT_FOLLOW_PROMPT,
      DEFAULT_FOLLOW_BUTTON,
      "followcheck:auto_789"
    );
  });

  it("should deliver a follow-gated read fallback once the user follows", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      requireFollow: true,
      trackedLinks: [],
    });
    mockGetUserFollowStatus.mockResolvedValue(true);

    const processor = getProcessor();
    await processor(
      createMockPostbackJob({
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        payload: "reveal:auto_789",
        fallback: true,
      })
    );

    expect(mockSendDirectMessage).toHaveBeenCalledWith(
      "decrypted_token",
      "ig_456",
      "commenter_999",
      "Hey commenter_user! Here is the link: https://example.com"
    );
  });
});

describe("DM Worker - public reply rotation", () => {
  const replyAutomation = {
    ...mockAutomation,
    publicReplyEnabled: true,
    publicReplyMessages: ["Sent, {username}!", "Check your DMs."],
  };

  it("posts the text reserved by the least-used rotation", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([replyAutomation]);
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockReserveInstagramPublicReply).toHaveBeenCalledWith({
      automationId: "auto_789",
      commentId: "comment_555",
      replies: ["Sent, {username}!", "Check your DMs."],
    });
    expect(mockSendCommentReply).toHaveBeenCalledWith(
      "decrypted_token",
      "comment_555",
      "Sent, commenter_user!"
    );
    // The log row exists before the reservation writes to it.
    expect(mockPrisma.dmLog.create.mock.invocationCallOrder[0]).toBeLessThan(
      mockReserveInstagramPublicReply.mock.invocationCallOrder[0]
    );
  });

  it("reuses the text stored by an earlier attempt without a new pick", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([replyAutomation]);
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_log",
      status: "SENT",
      publicReplySentAt: null,
      publicReplyText: "Check your DMs.",
    });
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockReserveInstagramPublicReply).not.toHaveBeenCalled();
    expect(mockSendCommentReply).toHaveBeenCalledWith(
      "decrypted_token",
      "comment_555",
      "Check your DMs."
    );
    // The DM was already sent, so only the public reply is retried.
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("records the error when the reservation fails, and still sends the DM", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([replyAutomation]);
    mockReserveInstagramPublicReply.mockRejectedValue(new Error("db down"));
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockSendCommentReply).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { publicReplyError: expect.stringContaining("db down") },
      })
    );
    expect(mockSendPrivateReply).toHaveBeenCalled();
  });
});

describe("DM Worker - ordinary comments", () => {
  const campaign = {
    ...mockAutomation,
    publicReplyEnabled: true,
    publicReplyMessages: ["Sent, {username}!", "Check your DMs."],
    replyContext: "The board voted Jensen Huang back as CEO.",
  };
  const ordinaryJob = () =>
    createMockJob({ ...mockJobData, commentText: "Board is only for taking profits." });
  const logWhere = {
    automationId_commentId: { automationId: "auto_789", commentId: "comment_555" },
  };

  beforeEach(() => {
    mockPrisma.automation.findMany.mockResolvedValue([campaign]);
    mockMatchKeywords.mockReturnValue({ matched: false, matchedKeyword: null });
  });

  it("answers in public with a written reply, recorded before sending, and sends no DM", async () => {
    mockWriteReply.mockResolvedValue({ action: "reply", text: "The stock agreed with you." });
    const processor = getProcessor();

    await processor(ordinaryJob());

    expect(mockWriteReply).toHaveBeenCalledWith({
      platform: "instagram",
      context: "The board voted Jensen Huang back as CEO.",
      comment: "Board is only for taking profits.",
      authorName: "commenter_user",
    });
    expect(mockPrisma.instagramReplyLog.create).toHaveBeenCalled();
    expect(mockPrisma.instagramReplyLog.update).toHaveBeenCalledWith({
      where: logWhere,
      data: { replyText: "The stock agreed with you." },
    });
    expect(mockSendCommentReply).toHaveBeenCalledWith(
      "decrypted_token",
      "comment_555",
      "The stock agreed with you."
    );
    expect(mockPrisma.instagramReplyLog.update).toHaveBeenLastCalledWith({
      where: logWhere,
      data: { status: "SENT", replyId: "reply_001", attempts: 1, error: null },
    });
    expect(mockReserveInstagramPublicReply).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.create).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("records a skip and posts nothing", async () => {
    mockWriteReply.mockResolvedValue({ action: "skip", reason: "sexist remark" });
    const processor = getProcessor();

    await processor(ordinaryJob());

    expect(mockSendCommentReply).not.toHaveBeenCalled();
    expect(mockPrisma.instagramReplyLog.update).toHaveBeenCalledWith({
      where: logWhere,
      data: { status: "SKIPPED", replyText: "sexist remark", attempts: 1, error: null },
    });
  });

  it("does nothing for a comment already answered or skipped", async () => {
    for (const status of ["SENT", "SKIPPED"]) {
      mockPrisma.instagramReplyLog.findUnique.mockResolvedValue({ status, replyText: "x" });
      await getProcessor()(ordinaryJob());
    }
    expect(mockWriteReply).not.toHaveBeenCalled();
    expect(mockSendCommentReply).not.toHaveBeenCalled();
  });

  it("retries a failed send with the text already written, without asking again", async () => {
    mockPrisma.instagramReplyLog.findUnique.mockResolvedValue({
      status: "FAILED",
      replyText: "The stock agreed with you.",
    });
    const processor = getProcessor();

    await processor(ordinaryJob());

    expect(mockWriteReply).not.toHaveBeenCalled();
    expect(mockPrisma.instagramReplyLog.create).not.toHaveBeenCalled();
    expect(mockSendCommentReply).toHaveBeenCalledWith(
      "decrypted_token",
      "comment_555",
      "The stock agreed with you."
    );
  });

  it("records a writer failure and throws so the job is retried", async () => {
    mockWriteReply.mockRejectedValue(new Error("Adaption answered HTTP 500"));
    const processor = getProcessor();

    await expect(processor(ordinaryJob())).rejects.toThrow(/HTTP 500/);

    expect(mockSendCommentReply).not.toHaveBeenCalled();
    expect(mockPrisma.instagramReplyLog.update).toHaveBeenCalledWith({
      where: logWhere,
      data: { status: "FAILED", attempts: 1, error: "Adaption answered HTTP 500" },
    });
  });

  it("records a missing token without retrying", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...campaign, instagramAccount: { ...campaign.instagramAccount, accessToken: null } },
    ]);
    const processor = getProcessor();

    await processor(ordinaryJob());

    expect(mockWriteReply).not.toHaveBeenCalled();
    expect(mockPrisma.instagramReplyLog.update).toHaveBeenCalledWith({
      where: logWhere,
      data: { status: "FAILED", attempts: 1, error: "No Instagram access token available" },
    });
  });

  it("leaves replies inside a thread, other posts' campaigns and campaigns without a context alone", async () => {
    const processor = getProcessor();
    await processor(createMockJob({ ...mockJobData, parentId: "comment_1" } as typeof mockJobData));

    mockPrisma.automation.findMany.mockResolvedValue([
      { ...campaign, postId: null, matchAnyPost: true },
    ]);
    await processor(ordinaryJob());

    mockPrisma.automation.findMany.mockResolvedValue([{ ...campaign, replyContext: null }]);
    await processor(ordinaryJob());

    mockPrisma.automation.findMany.mockResolvedValue([{ ...campaign, publicReplyEnabled: false }]);
    await processor(ordinaryJob());

    expect(mockWriteReply).not.toHaveBeenCalled();
    expect(mockPrisma.instagramReplyLog.create).not.toHaveBeenCalled();
  });

  it("gives a trigger comment the fixed DM confirmation, not a written reply", async () => {
    mockMatchKeywords.mockReturnValue({ matched: true, matchedKeyword: "LINK" });
    const processor = getProcessor();

    await processor(createMockJob());

    expect(mockWriteReply).not.toHaveBeenCalled();
    expect(mockReserveInstagramPublicReply).toHaveBeenCalled();
    expect(mockSendCommentReply).toHaveBeenCalledWith(
      "decrypted_token",
      "comment_555",
      "Sent, commenter_user!"
    );
    expect(mockSendPrivateReply).toHaveBeenCalled();
    expect(mockPrisma.instagramReplyLog.create).not.toHaveBeenCalled();
  });
});

describe("DM Worker - rate-limit requeue", () => {
  it("numbers each requeue from the job's own requeueAttempt", async () => {
    mockReserveDMSlot.mockResolvedValue({
      allowed: false,
      currentCount: 750,
      remainingDMs: 0,
      shouldRequeue: true,
      requeueDelayMs: 1800000,
      shouldSkip: false,
      reserved: false,
    });

    await getProcessor()(createMockJob({ ...mockJobData, requeueAttempt: 1 } as typeof mockJobData));

    expect(mockReserveDMSlot).toHaveBeenCalledWith("ig_456", 1);
    expect(mockEnqueueDm).toHaveBeenCalledWith(
      {
        name: "process-comment",
        data: expect.objectContaining({ requeueAttempt: 2 }),
      },
      { id: "comment_ig_456_comment_555_retry_2", delayMs: 1800000 }
    );
  });
});

describe("DM Worker - subrequest budget", () => {
  const BUDGET = Symbol.for("openreply.subrequest-budget");
  const globals = globalThis as Record<symbol, unknown>;

  function stubBudget(remaining: number) {
    globals[BUDGET] = () => ({ limit: 50, used: 50 - remaining, remaining: () => remaining });
  }

  afterEach(() => {
    delete globals[BUDGET];
  });

  const second = { ...mockAutomation, id: "auto_second" };

  it("handles every matching campaign when no budget is counted", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([mockAutomation, second]);

    await getProcessor()(createMockJob());

    expect(mockSendPrivateReply).toHaveBeenCalledTimes(2);
  });

  it("stops before a second campaign that might not fit, after the first did its work", async () => {
    stubBudget(10);
    mockPrisma.automation.findMany.mockResolvedValue([mockAutomation, second]);

    await expect(getProcessor()(createMockJob())).rejects.toBeInstanceOf(ContinueLater);

    // The first campaign went out; the second waits for the next invocation.
    expect(mockSendPrivateReply).toHaveBeenCalledTimes(1);
    expect(mockPrisma.dmLog.findUnique).toHaveBeenCalledTimes(1);
  });

  it("does not count a campaign that had nothing left to do", async () => {
    stubBudget(10);
    mockPrisma.automation.findMany.mockResolvedValue([mockAutomation, second]);
    // The first campaign already sent its DM on an earlier run.
    mockPrisma.dmLog.findUnique
      .mockResolvedValueOnce({ status: "SENT", publicReplySentAt: null })
      .mockResolvedValue(null);

    await getProcessor()(createMockJob());

    expect(mockSendPrivateReply).toHaveBeenCalledTimes(1);
  });

  it("carries on while enough budget is left", async () => {
    stubBudget(40);
    mockPrisma.automation.findMany.mockResolvedValue([mockAutomation, second]);

    await getProcessor()(createMockJob());

    expect(mockSendPrivateReply).toHaveBeenCalledTimes(2);
  });
});

describe("recordDmJobFailure", () => {
  it("records an ERROR event with the job's id, attempts and comment", async () => {
    await recordDmJobFailure(
      "comment_ig_456_comment_555",
      { name: "process-comment", data: mockJobData },
      3,
      new Error("Meta said no")
    );

    expect(mockPrisma.instagramAccount.findUnique).toHaveBeenCalledWith({
      where: { instagramId: "ig_456" },
      select: { workspaceId: true },
    });
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith({
      data: {
        workspaceId: "workspace_123",
        source: "WORKER",
        level: "ERROR",
        message: "DM worker job comment_ig_456_comment_555 failed: Meta said no",
        payload: {
          jobId: "comment_ig_456_comment_555",
          attemptsMade: 3,
          instagramAccountId: "ig_456",
          commentId: "comment_555",
        },
      },
    });
  });

  it("records a postback failure without a comment id", async () => {
    mockPrisma.instagramAccount.findUnique.mockResolvedValue(null);

    await recordDmJobFailure(
      "postback_1",
      {
        name: "process-postback",
        data: { instagramAccountId: "ig_456", userId: "u_1", payload: "reveal:auto_789" },
      },
      3,
      new Error("boom")
    );

    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: null,
        payload: expect.objectContaining({ jobId: "postback_1", commentId: null }),
      }),
    });
  });

  it("never throws when the event cannot be written", async () => {
    mockPrisma.operationalEvent.create.mockRejectedValue(new Error("D1 down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      recordDmJobFailure(
        "job_1",
        { name: "process-comment", data: mockJobData },
        3,
        new Error("boom")
      )
    ).resolves.toBeUndefined();
    error.mockRestore();
  });
});

describe("DM Worker - sends that must not repeat", () => {
  const replyAutomation = {
    ...mockAutomation,
    publicReplyEnabled: true,
    publicReplyMessages: ["Sent, {username}!"],
  };
  const dmLogWhere = {
    automationId_commentId: { automationId: "auto_789", commentId: "comment_555" },
  };
  const markers = () => fakeCoordinator("sends:ig_456");

  it("marks the public reply before sending it", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([replyAutomation]);

    await getProcessor()(createMockJob());

    expect(await markers().get("public-reply:auto_789:comment_555")).not.toBeNull();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith({
      where: dmLogWhere,
      data: { publicReplySentAt: expect.any(Date), publicReplyError: null },
    });
  });

  it("does not post the public reply again after a run that may have posted it", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([replyAutomation]);
    // An earlier run wrote the marker and was killed before its log update.
    await markers().put("public-reply:auto_789:comment_555", "earlier", 60_000);

    await getProcessor()(createMockJob());

    expect(mockSendCommentReply).not.toHaveBeenCalled();
    // Recorded as sent, with the reason, so it is never posted twice.
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith({
      where: dmLogWhere,
      data: { publicReplySentAt: expect.any(Date), publicReplyError: UNKNOWN_OUTCOME },
    });
    // The DM still goes out.
    expect(mockSendPrivateReply).toHaveBeenCalled();
  });

  it("lets a retry post the public reply after Instagram refused it", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([replyAutomation]);
    mockSendCommentReply.mockRejectedValueOnce(
      new MetaApiError(100, undefined, undefined, "Invalid parameter")
    );

    await getProcessor()(createMockJob());
    expect(await markers().get("public-reply:auto_789:comment_555")).toBeNull();

    mockPrisma.dmLog.findUnique.mockResolvedValue({
      status: "SENT",
      publicReplySentAt: null,
      publicReplyText: "Sent, {username}!",
    });
    await getProcessor()(createMockJob());

    expect(mockSendCommentReply).toHaveBeenCalledTimes(2);
    expect(mockPrisma.dmLog.update).toHaveBeenLastCalledWith({
      where: dmLogWhere,
      data: { publicReplySentAt: expect.any(Date), publicReplyError: null },
    });
  });

  it("does not write a second public reply after a run that may have posted it", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...replyAutomation, replyContext: "Some context." },
    ]);
    mockMatchKeywords.mockReturnValue({ matched: false, matchedKeyword: null });
    mockWriteReply.mockResolvedValue({ action: "reply", text: "Written." });
    await markers().put("written-reply:auto_789:comment_555", "earlier", 60_000);

    await getProcessor()(createMockJob());

    expect(mockSendCommentReply).not.toHaveBeenCalled();
    expect(mockPrisma.instagramReplyLog.update).toHaveBeenLastCalledWith({
      where: dmLogWhere,
      data: { status: "FAILED", attempts: 1, error: UNKNOWN_OUTCOME },
    });
  });

  it("does not send the reveal again after a run that may have sent it", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({ ...mockAutomation, trackedLinks: [] });
    await markers().put("reveal:postback_job_001", "earlier", 60_000);

    await getProcessor()(createMockPostbackJob());

    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(mockSendDirectMessageWithLinkButton).not.toHaveBeenCalled();
    // Recorded as SENT, so a read fallback does not send it either.
    expect(mockPrisma.dmLog.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ status: "SENT", errorMessage: UNKNOWN_OUTCOME }),
        update: expect.objectContaining({ status: "SENT", errorMessage: UNKNOWN_OUTCOME }),
      })
    );
  });

  it("marks the reveal and its follow-up by the tap's job id", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({
      ...mockAutomation,
      trackedLinks: [],
      followUpEnabled: true,
      followUpMessage: "Thanks for following!",
    });

    await getProcessor()(createMockPostbackJob());

    expect(mockSendDirectMessage).toHaveBeenCalledTimes(2);
    expect(await markers().get("reveal:postback_job_001")).not.toBeNull();
    expect(await markers().get("follow-up:postback_job_001")).not.toBeNull();
    expect(mockPrisma.dmLog.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ status: "SENT", errorMessage: null }),
      })
    );

    // A second run of the same job sends neither.
    await getProcessor()(createMockPostbackJob());
    expect(mockSendDirectMessage).toHaveBeenCalledTimes(2);
  });
});

describe("DM Worker - budget checks before each send", () => {
  const BUDGET = Symbol.for("openreply.subrequest-budget");
  const globals = globalThis as Record<symbol, unknown>;

  function stubBudget(remaining: number) {
    globals[BUDGET] = () => ({ limit: 50, used: 50 - remaining, remaining: () => remaining });
  }

  afterEach(() => {
    delete globals[BUDGET];
  });

  it("stops before taking a usage slot for the DM, so nothing needs undoing", async () => {
    stubBudget(9);

    await expect(getProcessor()(createMockJob())).rejects.toBeInstanceOf(ContinueLater);

    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockReleaseWorkspaceDMReservation).not.toHaveBeenCalled();
    expect(mockReserveDMSlot).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("sends the DM with exactly enough budget left", async () => {
    stubBudget(10);
    await getProcessor()(createMockJob());
    expect(mockSendPrivateReply).toHaveBeenCalled();
  });

  it("stops before the public reply, without choosing a text", async () => {
    stubBudget(15);
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...mockAutomation, publicReplyEnabled: true, publicReplyMessages: ["Sent."] },
    ]);

    await expect(getProcessor()(createMockJob())).rejects.toBeInstanceOf(ContinueLater);

    expect(mockReserveInstagramPublicReply).not.toHaveBeenCalled();
    expect(mockSendCommentReply).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
  });

  it("passes ContinueLater and LockUnavailableError from the public reply up to the runner", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...mockAutomation, publicReplyEnabled: true, publicReplyMessages: ["Sent."] },
    ]);
    const { LockUnavailableError } = await import("../lib/cloudflare/coordinator");

    for (const error of [new ContinueLater("lock polling"), new LockUnavailableError("choose")]) {
      mockReserveInstagramPublicReply.mockRejectedValueOnce(error);
      await expect(getProcessor()(createMockJob())).rejects.toBe(error);
    }
    // Neither is recorded as a failed public reply, and no DM went out.
    expect(mockPrisma.dmLog.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ publicReplyError: expect.anything() }),
      })
    );
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("stops before a written reply", async () => {
    stubBudget(3);
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        publicReplyEnabled: true,
        publicReplyMessages: ["Sent."],
        replyContext: "Context.",
      },
    ]);
    mockMatchKeywords.mockReturnValue({ matched: false, matchedKeyword: null });
    mockWriteReply.mockResolvedValue({ action: "reply", text: "Written." });

    await expect(getProcessor()(createMockJob())).rejects.toBeInstanceOf(ContinueLater);

    // The text was written and stored; only the send waits.
    expect(mockWriteReply).toHaveBeenCalled();
    expect(mockSendCommentReply).not.toHaveBeenCalled();
    // Not recorded as a failure; the continuation sends the stored text.
    expect(mockPrisma.instagramReplyLog.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) })
    );
  });

  it("stops before taking a usage slot for a reveal", async () => {
    stubBudget(11);
    mockPrisma.automation.findMany.mockResolvedValue([]);
    mockPrisma.automation.findFirst.mockResolvedValue({ ...mockAutomation, trackedLinks: [] });

    await expect(getProcessor()(createMockPostbackJob())).rejects.toBeInstanceOf(ContinueLater);

    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(await fakeCoordinator("sends:ig_456").get("reveal:postback_job_001")).toBeNull();
  });
});

describe("DM Worker - comment DM and reveal markers", () => {
  const markers = () => fakeCoordinator("sends:ig_456");
  const dmLogWhere = {
    automationId_commentId: { automationId: "auto_789", commentId: "comment_555" },
  };
  const tap = (id = "postback_job_001") => ({
    ...createMockPostbackJob(),
    id,
  });
  const readFallback = () => ({
    ...createMockPostbackJob({
      instagramAccountId: "ig_456",
      userId: "commenter_999",
      payload: "reveal:auto_789",
      fallback: true,
    }),
    id: "read_fallback_ig_456_commenter_999_auto_789",
  });

  beforeEach(() => {
    mockPrisma.automation.findFirst.mockResolvedValue({ ...mockAutomation, trackedLinks: [] });
  });

  it("marks the comment DM before sending it", async () => {
    await getProcessor()(createMockJob());

    expect(mockSendPrivateReply).toHaveBeenCalledTimes(1);
    expect(await markers().get("private-reply:auto_789:comment_555")).not.toBeNull();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith({
      where: dmLogWhere,
      data: { status: "SENT", dmSentAt: expect.any(Date), errorMessage: null },
    });
  });

  it("sends no comment DM after a run that may have sent it, and records it as SENT", async () => {
    await markers().put("private-reply:auto_789:comment_555", "earlier", 60_000);

    await getProcessor()(createMockJob());

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockSendPrivateReplyWithLinkButton).not.toHaveBeenCalled();
    expect(mockSendPrivateReplyWithButton).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith({
      where: dmLogWhere,
      data: { status: "SENT", dmSentAt: expect.any(Date), errorMessage: UNKNOWN_OUTCOME },
    });
    // Counted as sent, so the usage slot is kept.
    expect(mockReleaseWorkspaceDMReservation).not.toHaveBeenCalled();
  });

  it("does not send the inline fallback when the button DM timed out", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        trackedLinks: [{ slug: "abc", label: "Primary", destinationUrl: "https://x.com" }],
      },
    ]);
    mockSendPrivateReplyWithLinkButton.mockRejectedValueOnce(new TypeError("fetch failed"));

    await expect(getProcessor()(createMockJob())).rejects.toThrow("fetch failed");

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    // The button DM may have gone out, so the marker stays.
    expect(await markers().get("private-reply:auto_789:comment_555")).not.toBeNull();
  });

  it("marks every tap as a reveal on its way, then sends", async () => {
    await getProcessor()(tap());

    expect(mockSendDirectMessage).toHaveBeenCalledTimes(1);
    expect(await markers().get("reveal-any:auto_789:commenter_999")).not.toBeNull();
    expect(await markers().get("reveal:postback_job_001")).not.toBeNull();
    expect(markers().put.mock.invocationCallOrder[0]).toBeLessThan(
      mockSendDirectMessage.mock.invocationCallOrder[0]
    );
  });

  it("sends nothing from the read fallback after a tap whose run was killed", async () => {
    // The tap marked the reveal, then died before writing any DM log.
    await markers().put("reveal-any:auto_789:commenter_999", "tap", 60_000);
    mockPrisma.dmLog.findUnique.mockResolvedValue(null);

    await getProcessor()(readFallback());

    expect(mockSendDirectMessage).not.toHaveBeenCalled();
    expect(mockReserveWorkspaceDMSend).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.upsert).not.toHaveBeenCalled();
  });

  it("sends nothing from the read fallback after a completed tap", async () => {
    await getProcessor()(tap());
    expect(mockSendDirectMessage).toHaveBeenCalledTimes(1);

    await getProcessor()(readFallback());

    expect(mockSendDirectMessage).toHaveBeenCalledTimes(1);
  });

  it("re-sends the reveal on a second tap", async () => {
    await getProcessor()(tap("postback_job_001"));
    await getProcessor()(tap("postback_job_002"));

    expect(mockSendDirectMessage).toHaveBeenCalledTimes(2);
  });

  it("sends the read fallback once, marking the shared reveal", async () => {
    await getProcessor()(readFallback());
    expect(mockSendDirectMessage).toHaveBeenCalledTimes(1);
    expect(await markers().get("reveal-any:auto_789:commenter_999")).not.toBeNull();

    // A second fallback, or a redelivery, sends nothing.
    await getProcessor()(readFallback());
    expect(mockSendDirectMessage).toHaveBeenCalledTimes(1);
  });

  it("lets the read fallback try again after Instagram refused it", async () => {
    mockSendDirectMessage.mockRejectedValueOnce(
      new MetaApiError(100, undefined, undefined, "Invalid parameter")
    );
    await expect(getProcessor()(readFallback())).rejects.toThrow("Invalid parameter");
    expect(await markers().get("reveal-any:auto_789:commenter_999")).toBeNull();

    await getProcessor()(readFallback());
    expect(mockSendDirectMessage).toHaveBeenCalledTimes(2);
  });
});
