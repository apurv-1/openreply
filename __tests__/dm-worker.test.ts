import { describe, it, expect, vi, beforeEach } from "vitest";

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
  mockPauseDMs,
  mockRecordDMAccepted,
  mockUpdateData,
  mockMoveToDelayed,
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
      updateMany: vi.fn(),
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
  mockPauseDMs: vi.fn(),
  mockRecordDMAccepted: vi.fn(),
  mockUpdateData: vi.fn(),
  mockMoveToDelayed: vi.fn(),
  mockReserveWorkspaceDMSend: vi.fn(),
  mockReleaseWorkspaceDMReservation: vi.fn(),
  mockSendCommentReply: vi.fn(),
  mockReserveInstagramPublicReply: vi.fn(),
  mockWriteReply: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  prisma: mockPrisma,
}));

vi.mock("@/lib/meta/client", () => {
  class MetaApiError extends Error {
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
  }
  class RateLimitError extends MetaApiError {
    constructor(code: number, message: string) {
      super(code, undefined, undefined, message);
      this.name = "RateLimitError";
    }
  }
  return {
  sendPrivateReply: mockSendPrivateReply,
  sendPrivateReplyWithLinkButton: mockSendPrivateReplyWithLinkButton,
  sendPrivateReplyWithButton: mockSendPrivateReplyWithButton,
  getUserFollowStatus: mockGetUserFollowStatus,
  sendDirectMessageWithButton: mockSendDirectMessageWithButton,
  sendDirectMessage: mockSendDirectMessage,
  sendDirectMessageWithLinkButton: mockSendDirectMessageWithLinkButton,
  sendCommentReply: mockSendCommentReply,
  MetaApiError,
  RateLimitError,
  };
});

vi.mock("@/lib/meta/oauth", () => ({
  decryptToken: mockDecryptToken,
}));

vi.mock("@/lib/utils/keyword-matcher", () => ({
  matchKeywords: mockMatchKeywords,
}));

vi.mock("@/lib/utils/rate-limiter", () => ({
  DM_INTERVAL_MS: 36_000,
  reserveDMSlot: mockReserveDMSlot,
  pauseDMs: mockPauseDMs,
  recordDMAccepted: mockRecordDMAccepted,
}));

vi.mock("@/lib/billing/usage", () => ({
  reserveWorkspaceDMSend: mockReserveWorkspaceDMSend,
  releaseWorkspaceDMReservation: mockReleaseWorkspaceDMReservation,
}));

vi.mock("@/lib/campaigns/reply-rotation", () => ({
  reserveInstagramPublicReply: mockReserveInstagramPublicReply,
}));

vi.mock("@/lib/replies/writer", () => ({ writeReply: mockWriteReply }));

vi.mock("@/lib/ops/worker-health", () => ({
  recordWorkerAlert: vi.fn(),
}));

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: vi.fn(),
  POSTBACK_JOB_NAME: "process-postback",
}));

vi.mock("bullmq", () => {
  function MockWorker(_name: string, processor: unknown) {
    (global as Record<string, unknown>).__dmWorkerProcessor = processor;
    return {
      on: vi.fn(),
      close: vi.fn(),
    };
  }
  class DelayedError extends Error {
    name = "DelayedError";
  }
  return {
    Worker: MockWorker,
    DelayedError,
  };
});

import { createDMWorker } from "../lib/queue/dm-worker";
import { RateLimitError } from "../lib/meta/client";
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

function getProcessor(): (job: {
  name?: string;
  data: typeof mockJobData | Record<string, unknown>;
  id: string;
  attemptsMade: number;
}, token?: string) => Promise<void> {
  createDMWorker();
  return (global as Record<string, unknown>).__dmWorkerProcessor as (job: {
    name?: string;
    data: typeof mockJobData | Record<string, unknown>;
    id: string;
    attemptsMade: number;
  }, token?: string) => Promise<void>;
}

function createMockJob(data: Record<string, unknown> = mockJobData) {
  return {
    data,
    id: "job_001",
    attemptsMade: 0,
    updateData: mockUpdateData,
    moveToDelayed: mockMoveToDelayed,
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
  mockReserveDMSlot.mockResolvedValue(null);
  mockPauseDMs.mockImplementation(async () => Date.now() + 1_800_000);
  mockRecordDMAccepted.mockResolvedValue(undefined);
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
    expect(mockReserveDMSlot).toHaveBeenCalledWith("ig_456", undefined);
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

  it("should move the job to its slot and release monthly usage when it has to wait", async () => {
    const slot = Date.now() + 72_000;
    mockReserveDMSlot.mockResolvedValue(slot);

    const processor = getProcessor();
    await expect(processor(createMockJob(), "token_1")).rejects.toMatchObject({
      name: "DelayedError",
    });

    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledWith(
      "workspace_123",
      usagePeriodStart
    );
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockUpdateData).toHaveBeenCalledWith({ ...mockJobData, dmSlotAt: slot });
    expect(mockMoveToDelayed).toHaveBeenCalledWith(slot, "token_1");
    expect(mockPrisma.dmLog.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PENDING" }),
      })
    );
  });

  it("should hand back the slot it waited for", async () => {
    const processor = getProcessor();
    await processor(createMockJob({ ...mockJobData, dmSlotAt: 1234 }));

    expect(mockReserveDMSlot).toHaveBeenCalledWith("ig_456", 1234);
    expect(mockSendPrivateReply).toHaveBeenCalledTimes(1);
  });

  it("should pause first DMs and wait, not fail, when Instagram refuses one", async () => {
    const pausedUntil = Date.now() + 1_800_000;
    mockPauseDMs.mockResolvedValue(pausedUntil);
    mockSendPrivateReply.mockRejectedValue(new RateLimitError(613, "too many"));

    const processor = getProcessor();
    await expect(processor(createMockJob(), "token_1")).rejects.toMatchObject({
      name: "DelayedError",
    });

    expect(mockPauseDMs).toHaveBeenCalledWith("ig_456");
    expect(mockMoveToDelayed).toHaveBeenCalledWith(
      pausedUntil + 36_000,
      "token_1"
    );
    expect(mockRecordDMAccepted).not.toHaveBeenCalled();
    expect(mockReleaseWorkspaceDMReservation).toHaveBeenCalledTimes(1);
    expect(mockPrisma.dmLog.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "FAILED" }),
      })
    );
  });

  it("should not send a plain-text copy when a link button is rate limited", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      {
        ...mockAutomation,
        trackedLinks: [
          { slug: "abc", label: null, destinationUrl: "https://example.com" },
        ],
      },
    ]);
    mockSendPrivateReplyWithLinkButton.mockRejectedValue(
      new RateLimitError(613, "too many")
    );

    const processor = getProcessor();
    await expect(processor(createMockJob())).rejects.toMatchObject({
      name: "DelayedError",
    });

    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("should close a waiting DM, and not answer in public, when its campaign no longer matches", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([
      { ...mockAutomation, publicReplyEnabled: true, replyContext: "context" },
    ]);
    mockMatchKeywords.mockReturnValue({ matched: false, matchedKeyword: null });

    const processor = getProcessor();
    await processor(createMockJob({ ...mockJobData, dmSlotAt: 1234 }));

    expect(mockPrisma.dmLog.updateMany).toHaveBeenCalledWith({
      where: {
        commentId: "comment_555",
        status: "PENDING",
        automationId: { notIn: [] },
      },
      data: expect.objectContaining({ status: "FAILED" }),
    });
    expect(mockWriteReply).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
  });

  it("should give up with SKIPPED_RATE_LIMIT once the wait passes Instagram's window", async () => {
    mockPrisma.dmLog.findUnique.mockResolvedValue({
      id: "existing_log",
      status: "PENDING",
      createdAt: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
    });
    mockReserveDMSlot.mockResolvedValue(Date.now() + 60_000);

    const processor = getProcessor();
    await processor(createMockJob());

    expect(mockMoveToDelayed).not.toHaveBeenCalled();
    expect(mockSendPrivateReply).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SKIPPED_RATE_LIMIT" }),
      })
    );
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

  it("posts nothing in public until the DM has gone out", async () => {
    mockPrisma.automation.findMany.mockResolvedValue([replyAutomation]);
    const processor = getProcessor();

    await processor(createMockJob());
    expect(mockSendPrivateReply.mock.invocationCallOrder[0]).toBeLessThan(
      mockSendCommentReply.mock.invocationCallOrder[0]
    );

    mockSendCommentReply.mockClear();
    mockReserveDMSlot.mockResolvedValue(Date.now() + 60_000);
    await expect(processor(createMockJob())).rejects.toMatchObject({
      name: "DelayedError",
    });
    mockReserveDMSlot.mockResolvedValue(null);
    mockSendPrivateReply.mockRejectedValue(new Error("user not found"));
    await expect(processor(createMockJob())).rejects.toThrow("user not found");
    expect(mockSendCommentReply).not.toHaveBeenCalled();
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
