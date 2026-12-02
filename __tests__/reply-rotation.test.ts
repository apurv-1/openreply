/**
 * Least-used public reply rotation.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockPrisma, mockWithLock, calls } = vi.hoisted(() => {
  const calls: string[] = [];
  const mockPrisma = {
    dmLog: {
      findUnique: vi.fn(),
      groupBy: vi.fn(),
      update: vi.fn(),
    },
    youTubeReplyLog: {
      findUnique: vi.fn(),
      groupBy: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
  };
  // Records the lock and its release around the guarded work.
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
  return { mockPrisma, mockWithLock, calls };
});

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/cloudflare/coordinator", () => ({ withLock: mockWithLock }));

import {
  chooseLeastUsed,
  reserveInstagramPublicReply,
  reserveYouTubeReply,
} from "../lib/campaigns/reply-rotation";

describe("chooseLeastUsed", () => {
  it("uses every reply once before any reply repeats", () => {
    const replies = ["a", "b", "c", "d", "e"];
    const usage = new Map<string, number>();
    const firstRound: string[] = [];
    for (let i = 0; i < replies.length; i++) {
      const chosen = chooseLeastUsed(replies, usage);
      firstRound.push(chosen);
      usage.set(chosen, (usage.get(chosen) ?? 0) + 1);
    }
    expect([...firstRound].sort()).toEqual(replies);

    // The second round also covers every reply once.
    const secondRound: string[] = [];
    for (let i = 0; i < replies.length; i++) {
      const chosen = chooseLeastUsed(replies, usage);
      secondRound.push(chosen);
      usage.set(chosen, (usage.get(chosen) ?? 0) + 1);
    }
    expect([...secondRound].sort()).toEqual(replies);
  });

  it("breaks ties with the injected random", () => {
    const usage = new Map([["a", 1]]);
    // b, c and d are tied at 0.
    expect(chooseLeastUsed(["a", "b", "c", "d"], usage, () => 0)).toBe("b");
    expect(chooseLeastUsed(["a", "b", "c", "d"], usage, () => 0.5)).toBe("c");
    expect(chooseLeastUsed(["a", "b", "c", "d"], usage, () => 0.999)).toBe("d");
    // A random() of exactly 1 must still land inside the list.
    expect(chooseLeastUsed(["a", "b", "c", "d"], usage, () => 1)).toBe("d");
  });

  it("ignores counts for texts that are no longer in the list", () => {
    const usage = new Map([
      ["removed", 0],
      ["kept", 3],
      ["new", 2],
    ]);
    expect(chooseLeastUsed(["kept", "new"], usage, () => 0)).toBe("new");
  });

  it("counts a text listed twice as one candidate", () => {
    const usage = new Map([["a", 1]]);
    expect(chooseLeastUsed(["a", "b", "b"], usage, () => 0.9)).toBe("b");
  });

  it("refuses an empty list", () => {
    expect(() => chooseLeastUsed([], new Map())).toThrow();
  });
});

describe("reserveInstagramPublicReply", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
    mockPrisma.dmLog.findUnique.mockImplementation(async () => {
      calls.push("read");
      return { publicReplyText: null };
    });
    mockPrisma.dmLog.groupBy.mockImplementation(async () => {
      calls.push("groupBy");
      return [
        { publicReplyText: "first", _count: { _all: 2 } },
        { publicReplyText: "second", _count: { _all: 1 } },
      ];
    });
    mockPrisma.dmLog.update.mockResolvedValue({});
  });

  it("locks the campaign, counts usage, and records the least-used text", async () => {
    const chosen = await reserveInstagramPublicReply({
      automationId: "auto_1",
      commentId: "comment_1",
      replies: ["first", "second", "third"],
    });

    expect(chosen).toBe("third");
    expect(calls).toEqual(["lock reply:auto_1 choose", "read", "groupBy", "unlock"]);
    expect(mockPrisma.dmLog.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ["publicReplyText"],
        where: { automationId: "auto_1", publicReplyText: { not: null } },
      })
    );
    expect(mockPrisma.dmLog.update).toHaveBeenCalledWith({
      where: {
        automationId_commentId: {
          automationId: "auto_1",
          commentId: "comment_1",
        },
      },
      data: { publicReplyText: "third" },
    });
  });

  it("returns the stored text on a retry without a new pick", async () => {
    mockPrisma.dmLog.findUnique.mockImplementation(async () => {
      calls.push("read");
      return { publicReplyText: "stored" };
    });

    const chosen = await reserveInstagramPublicReply({
      automationId: "auto_1",
      commentId: "comment_1",
      replies: ["first", "second"],
    });

    expect(chosen).toBe("stored");
    expect(calls).toEqual(["lock reply:auto_1 choose", "read", "unlock"]);
    expect(mockPrisma.dmLog.groupBy).not.toHaveBeenCalled();
    expect(mockPrisma.dmLog.update).not.toHaveBeenCalled();
  });
});

describe("reserveYouTubeReply", () => {
  const comment = {
    commentId: "Ugx1",
    authorChannelId: "UCviewer",
    authorName: "@viewer",
    text: "Great breakdown",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    calls.length = 0;
  });

  it("creates a PENDING row with the least-used text, counting PENDING and SENT", async () => {
    mockPrisma.youTubeReplyLog.findUnique.mockImplementation(async () => {
      calls.push("read");
      return null;
    });
    mockPrisma.youTubeReplyLog.groupBy.mockImplementation(async () => {
      calls.push("groupBy");
      return [
        { replyText: "a", _count: { _all: 2 } },
        { replyText: "b", _count: { _all: 1 } },
      ];
    });
    mockPrisma.youTubeReplyLog.create.mockResolvedValue({ id: "log_1" });

    const result = await reserveYouTubeReply({
      automationId: "auto_1",
      comment,
      matchedKeyword: null,
      replies: ["a", "b", "c"],
    });

    expect(result).toEqual({ logId: "log_1", replyText: "c" });
    expect(calls).toEqual(["lock reply:auto_1 choose", "read", "groupBy", "unlock"]);
    expect(mockPrisma.youTubeReplyLog.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { automationId: "auto_1", status: { in: ["PENDING", "SENT"] } },
      })
    );
    expect(mockPrisma.youTubeReplyLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          automationId: "auto_1",
          commentId: "Ugx1",
          authorChannelId: "UCviewer",
          commentText: "Great breakdown",
          replyText: "c",
          status: "PENDING",
        }),
      })
    );
  });

  it("reuses the stored text on a retry and moves a FAILED row back to PENDING", async () => {
    mockPrisma.youTubeReplyLog.findUnique.mockResolvedValue({
      id: "log_9",
      replyText: "b",
      status: "FAILED",
    });

    const result = await reserveYouTubeReply({
      automationId: "auto_1",
      comment,
      matchedKeyword: null,
      replies: ["a", "b", "c"],
    });

    expect(result).toEqual({ logId: "log_9", replyText: "b" });
    expect(mockPrisma.youTubeReplyLog.groupBy).not.toHaveBeenCalled();
    expect(mockPrisma.youTubeReplyLog.create).not.toHaveBeenCalled();
    expect(mockPrisma.youTubeReplyLog.update).toHaveBeenCalledWith({
      where: { id: "log_9" },
      data: { status: "PENDING" },
    });
  });
});
