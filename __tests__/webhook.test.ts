/**
 * Webhook — Unit Tests
 *
 * Tests signature verification and comment event parsing.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  verifyWebhookSignature,
  parseCommentEvents,
  parseReadEvents,
} from "../lib/meta/webhook";
import { createHmac } from "crypto";
import { installEdgeCache, removeEdgeCache } from "./helpers/fake-edge-cache";

const { mockOperationalEventCreate, mockPrisma, mockEnqueueDmBatch } = vi.hoisted(
  () => {
    const mockOperationalEventCreate = vi.fn();
    return {
      mockOperationalEventCreate,
      mockPrisma: {
        operationalEvent: { create: mockOperationalEventCreate },
        webhookEvent: { create: vi.fn(), update: vi.fn() },
        instagramAccount: { findUnique: vi.fn() },
        dmLog: { findMany: vi.fn() },
      },
      mockEnqueueDmBatch: vi.fn(),
    };
  }
);

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));

vi.mock("@/lib/queue/client", () => ({ enqueueDmBatch: mockEnqueueDmBatch }));

vi.mock("@/app/generated/prisma/client", () => ({ Prisma: {} }));

import { POST } from "../app/api/webhook/route";

// Mock the environment variable
beforeEach(() => {
  vi.stubEnv("FACEBOOK_APP_SECRET", "test_app_secret_12345");
});

describe("verifyWebhookSignature", () => {
  function createSignature(payload: string, secret: string): string {
    return (
      "sha256=" + createHmac("sha256", secret).update(payload).digest("hex")
    );
  }

  it("should return true for valid signature", () => {
    const payload = '{"test": "data"}';
    const signature = createSignature(payload, "test_app_secret_12345");
    expect(verifyWebhookSignature(payload, signature)).toBe(true);
  });

  it("should return false for invalid signature", () => {
    const payload = '{"test": "data"}';
    const signature = "sha256=invalid_signature_here";
    expect(verifyWebhookSignature(payload, signature)).toBe(false);
  });

  it("should return false for null signature", () => {
    expect(verifyWebhookSignature('{"test": "data"}', null)).toBe(false);
  });

  it("should return false for empty signature", () => {
    expect(verifyWebhookSignature('{"test": "data"}', "")).toBe(false);
  });

  it("should return false when payload is tampered", () => {
    const originalPayload = '{"test": "data"}';
    const signature = createSignature(originalPayload, "test_app_secret_12345");
    const tamperedPayload = '{"test": "tampered"}';
    expect(verifyWebhookSignature(tamperedPayload, signature)).toBe(false);
  });

  it("should return false when signed with wrong secret", () => {
    const payload = '{"test": "data"}';
    const signature = createSignature(payload, "wrong_secret");
    expect(verifyWebhookSignature(payload, signature)).toBe(false);
  });
});

describe("parseCommentEvents", () => {
  it("should parse a valid comment event", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_456",
                text: "I want the LINK!",
                from: {
                  id: "user_789",
                  username: "testuser",
                },
                media: {
                  id: "media_101",
                },
              },
            },
          ],
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      instagramAccountId: "page_123",
      commentId: "comment_456",
      commentText: "I want the LINK!",
      commenterId: "user_789",
      commenterName: "testuser",
      mediaId: "media_101",
    });
  });

  it("carries parent_id for a reply inside a comment thread", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_457",
                parent_id: "comment_456",
                text: "Not true",
                from: { id: "user_789", username: "testuser" },
                media: { id: "media_101" },
              },
            },
          ],
        },
      ],
    };

    expect(parseCommentEvents(payload)[0].parentId).toBe("comment_456");
  });

  it("should ignore non-instagram objects", () => {
    const payload = {
      object: "page",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_456",
                text: "hello",
                from: { id: "user_789", username: "test" },
                media: { id: "media_101" },
              },
            },
          ],
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(0);
  });

  it("should ignore non-comment fields", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "messages",
              value: {
                id: "msg_456",
                text: "hello",
                from: { id: "user_789", username: "test" },
                media: { id: "media_101" },
              },
            },
          ],
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(0);
  });

  it("should handle multiple comment events in one payload", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_1",
                text: "LINK",
                from: { id: "user_1", username: "user1" },
                media: { id: "media_1" },
              },
            },
            {
              field: "comments",
              value: {
                id: "comment_2",
                text: "PRICE",
                from: { id: "user_2", username: "user2" },
                media: { id: "media_1" },
              },
            },
          ],
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(2);
  });

  it("should parse events with empty text so matching can decide later", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_1",
                text: "", // empty text
                from: { id: "user_1", username: "user1" },
                media: { id: "media_1" },
              },
            },
          ],
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(1);
    expect(events[0].commentText).toBe("");
  });

  it("should ignore comments from the connected account itself", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_1",
                text: "LINK",
                from: { id: "page_123", username: "ourbrand" },
                media: { id: "media_1" },
              },
            },
          ],
        },
      ],
    };

    expect(parseCommentEvents(payload)).toHaveLength(0);
  });

  it("should still parse other users' comments alongside a self-comment", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          changes: [
            {
              field: "comments",
              value: {
                id: "comment_1",
                text: "LINK",
                from: { id: "page_123", username: "ourbrand" },
                media: { id: "media_1" },
              },
            },
            {
              field: "comments",
              value: {
                id: "comment_2",
                text: "LINK",
                from: { id: "user_2", username: "user2" },
                media: { id: "media_1" },
              },
            },
          ],
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(1);
    expect(events[0].commenterId).toBe("user_2");
  });

  it("should handle entries without changes", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "page_123",
          time: 1234567890,
          // no changes field
        },
      ],
    };

    const events = parseCommentEvents(payload);
    expect(events).toHaveLength(0);
  });
});

describe("parseReadEvents", () => {
  it("should parse Instagram DM read receipts", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "ig_456",
          time: 1234567890,
          messaging: [
            {
              sender: { id: "commenter_999" },
              recipient: { id: "ig_456" },
              read: { watermark: 1770000000000 },
            },
          ],
        },
      ],
    };

    expect(parseReadEvents(payload)).toEqual([
      {
        instagramAccountId: "ig_456",
        userId: "commenter_999",
        watermark: 1770000000000,
      },
    ]);
  });

  it("should ignore read receipts from the connected account itself", () => {
    const payload = {
      object: "instagram",
      entry: [
        {
          id: "ig_456",
          time: 1234567890,
          messaging: [
            {
              sender: { id: "ig_456" },
              recipient: { id: "ig_456" },
              read: { watermark: 1770000000000 },
            },
          ],
        },
      ],
    };

    expect(parseReadEvents(payload)).toHaveLength(0);
  });
});

describe("POST /api/webhook with an invalid signature", () => {
  beforeEach(() => {
    // The real firstAtEdge runs against an in-memory Cache API.
    installEdgeCache();
    mockOperationalEventCreate.mockReset();
    mockOperationalEventCreate.mockResolvedValue({});
    // Pin the clock so the 50 requests cannot straddle a window boundary.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-22T10:01:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    removeEdgeCache();
  });

  it("logs one OperationalEvent for 50 unsigned POSTs in one window", async () => {
    for (let i = 0; i < 50; i++) {
      const response = await POST(
        new NextRequest("http://web:3000/api/webhook", {
          method: "POST",
          body: JSON.stringify({ object: "instagram", attempt: i }),
        })
      );
      expect(response.status).toBe(401);
    }

    expect(mockOperationalEventCreate).toHaveBeenCalledTimes(1);
    expect(mockOperationalEventCreate.mock.calls[0][0].data.message).toMatch(
      /first in this 10-minute window/
    );
  });

  it("logs again in the next 10-minute window", async () => {
    const unsigned = () =>
      POST(new NextRequest("http://web:3000/api/webhook", { method: "POST", body: "{}" }));
    await unsigned();
    await unsigned();
    vi.setSystemTime(new Date("2026-11-22T10:10:00Z"));
    await unsigned();

    expect(mockOperationalEventCreate).toHaveBeenCalledTimes(2);
  });
});

describe("POST /api/webhook with a valid signature", () => {
  function signedRequest(body: unknown): NextRequest {
    const raw = JSON.stringify(body);
    const signature =
      "sha256=" + createHmac("sha256", "test_app_secret_12345").update(raw).digest("hex");
    return new NextRequest("http://web:3000/api/webhook", {
      method: "POST",
      headers: { "x-hub-signature-256": signature },
      body: raw,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrisma.webhookEvent.create.mockResolvedValue({ id: "wh_1" });
    mockPrisma.webhookEvent.update.mockResolvedValue({});
    mockPrisma.instagramAccount.findUnique.mockResolvedValue({ workspaceId: "ws_1" });
    const opening = (commenterId: string, automationId: string, instagramId = "ig_1") => ({
      commenterId,
      automation: { id: automationId, instagramAccount: { instagramId } },
    });
    mockPrisma.dmLog.findMany.mockResolvedValue([
      opening("u_4", "auto_1"),
      // A second opening DM for the same campaign schedules one fallback only.
      opening("u_4", "auto_1"),
      // Someone else's opening DM, and one on another account.
      opening("u_9", "auto_2"),
      opening("u_4", "auto_3", "ig_other"),
    ]);
    mockEnqueueDmBatch.mockResolvedValue(undefined);
  });

  const delivery = {
    object: "instagram",
    entry: [
      {
        id: "ig_1",
        time: 1234567890,
        changes: [
          {
            field: "comments",
            value: {
              id: "c_1",
              text: "LINK",
              from: { id: "u_1", username: "one" },
              media: { id: "m_1" },
            },
          },
          {
            field: "comments",
            value: {
              id: "c_2",
              parent_id: "c_1",
              text: "LINK too",
              from: { id: "u_2", username: "two" },
              media: { id: "m_1" },
            },
          },
        ],
        messaging: [
          {
            sender: { id: "u_3" },
            recipient: { id: "ig_1" },
            postback: { payload: "reveal:auto_1", mid: "mid:abc:def" },
          },
          {
            sender: { id: "u_4" },
            recipient: { id: "ig_1" },
            read: { watermark: 1770000000000 },
          },
        ],
      },
    ],
  };

  it("sends every job of the delivery in one batch with the dedup ids", async () => {
    const response = await POST(signedRequest(delivery));
    expect(response.status).toBe(200);

    expect(mockEnqueueDmBatch).toHaveBeenCalledTimes(1);
    expect(mockEnqueueDmBatch.mock.calls[0][0]).toEqual([
      {
        job: {
          name: "process-comment",
          data: {
            instagramAccountId: "ig_1",
            commentId: "c_1",
            commentText: "LINK",
            commenterId: "u_1",
            commenterName: "one",
            mediaId: "m_1",
            source: "WEBHOOK",
          },
        },
        options: { id: "comment_ig_1_c_1" },
      },
      {
        job: {
          name: "process-comment",
          data: expect.objectContaining({ commentId: "c_2", parentId: "c_1" }),
        },
        options: { id: "comment_ig_1_c_2" },
      },
      {
        job: {
          name: "process-postback",
          data: {
            instagramAccountId: "ig_1",
            userId: "u_3",
            payload: "reveal:auto_1",
            mid: "mid:abc:def",
          },
        },
        // Colons in the mid become underscores, as under BullMQ.
        options: { id: "postback_ig_1_u_3_mid_abc_def" },
      },
      {
        job: {
          name: "process-postback",
          data: {
            instagramAccountId: "ig_1",
            userId: "u_4",
            payload: "reveal:auto_1",
            fallback: true,
          },
        },
        options: { id: "read_fallback_ig_1_u_4_auto_1", delayMs: 300_000 },
      },
    ]);
  });

  it("looks up the opening DMs of every read event in one query, matched in code", async () => {
    const reads = {
      object: "instagram",
      entry: [
        {
          id: "ig_1",
          time: 1,
          messaging: [
            { sender: { id: "u_4" }, recipient: { id: "ig_1" }, read: { watermark: 1 } },
            { sender: { id: "u_9" }, recipient: { id: "ig_1" }, read: { watermark: 1 } },
            // The same reader again in this delivery schedules nothing new.
            { sender: { id: "u_4" }, recipient: { id: "ig_1" }, read: { watermark: 2 } },
          ],
        },
      ],
    };

    expect((await POST(signedRequest(reads))).status).toBe(200);

    expect(mockPrisma.dmLog.findMany).toHaveBeenCalledTimes(1);
    expect(mockPrisma.dmLog.findMany).toHaveBeenCalledWith({
      where: {
        commenterId: { in: ["u_4", "u_9"] },
        status: "SENT",
        automation: {
          isActive: true,
          openingDmEnabled: true,
          instagramAccount: { instagramId: { in: ["ig_1"] } },
        },
      },
      select: {
        commenterId: true,
        automation: {
          select: { id: true, instagramAccount: { select: { instagramId: true } } },
        },
      },
    });
    const ids = mockEnqueueDmBatch.mock.calls[0][0].map(
      (item: { options: { id: string } }) => item.options.id
    );
    // auto_3 is on another account, so u_4 reading on ig_1 does not schedule it.
    expect(ids).toEqual(["read_fallback_ig_1_u_4_auto_1", "read_fallback_ig_1_u_9_auto_2"]);
  });

  it("skips the opening-DM query when the delivery has no read events", async () => {
    await POST(signedRequest({ object: "instagram", entry: [] }));
    expect(mockPrisma.dmLog.findMany).not.toHaveBeenCalled();
    expect(mockEnqueueDmBatch).toHaveBeenCalledWith([]);
  });

  it("marks the event PROCESSED with the account's workspace after enqueueing", async () => {
    await POST(signedRequest(delivery));

    // The workspace is looked up once per delivery, not once per comment.
    expect(mockPrisma.instagramAccount.findUnique).toHaveBeenCalledTimes(1);
    expect(mockPrisma.webhookEvent.update).toHaveBeenCalledTimes(1);
    expect(mockPrisma.webhookEvent.update).toHaveBeenCalledWith({
      where: { id: "wh_1" },
      data: { status: "PROCESSED", processedAt: expect.any(Date), workspaceId: "ws_1" },
    });
    expect(mockEnqueueDmBatch.mock.invocationCallOrder[0]).toBeLessThan(
      mockPrisma.webhookEvent.update.mock.invocationCallOrder[0]
    );
  });

  it("leaves the workspace unset for an unknown account", async () => {
    mockPrisma.instagramAccount.findUnique.mockResolvedValue(null);
    await POST(signedRequest(delivery));
    const { data } = mockPrisma.webhookEvent.update.mock.calls[0][0];
    expect(data.status).toBe("PROCESSED");
    expect(data).not.toHaveProperty("workspaceId");
  });

  it("marks the event FAILED and answers 500 when the batch cannot be sent", async () => {
    mockEnqueueDmBatch.mockRejectedValue(new Error("queue unavailable"));
    const response = await POST(signedRequest(delivery));
    expect(response.status).toBe(500);
    expect(mockPrisma.webhookEvent.update).toHaveBeenCalledWith({
      where: { id: "wh_1" },
      data: {
        status: "FAILED",
        errorMessage: "queue unavailable",
        processedAt: expect.any(Date),
      },
    });
  });
});
