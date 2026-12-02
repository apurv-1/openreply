/**
 * The scheduled jobs: each walks its accounts in id order from a cursor,
 * always finishes at least one, and hands the last one done to ContinueLater
 * when the subrequest budget runs low. runScheduledJob passes the cursor on
 * and skips the YouTube jobs while outbound writes are off.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const {
  mockPrisma,
  mockRefreshLongLivedToken,
  mockGetUserInfo,
  mockGetUserMedia,
  mockRecordFollowerSnapshot,
  mockBackfill,
} = vi.hoisted(() => ({
  mockPrisma: {
    workspace: { updateMany: vi.fn() },
    instagramAccount: { findMany: vi.fn(), update: vi.fn() },
    automation: { findMany: vi.fn(), updateMany: vi.fn() },
    followerSnapshot: { count: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  mockRefreshLongLivedToken: vi.fn(),
  mockGetUserInfo: vi.fn(),
  mockGetUserMedia: vi.fn(),
  mockRecordFollowerSnapshot: vi.fn(),
  mockBackfill: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/meta/oauth", () => ({
  decryptToken: (value: string) => `plain:${value}`,
  encryptToken: (value: string) => `enc:${value}`,
}));
vi.mock("@/lib/meta/client", () => ({
  refreshLongLivedToken: mockRefreshLongLivedToken,
  getUserInfo: mockGetUserInfo,
  getUserMedia: mockGetUserMedia,
}));
vi.mock("@/lib/reports/follower-history", () => ({
  recordFollowerSnapshot: mockRecordFollowerSnapshot,
  backfillFollowerHistory: mockBackfill,
}));

import { refreshTokens } from "../lib/jobs/refresh-tokens";
import { snapshotFollowers } from "../lib/jobs/snapshot-followers";
import { attachNextReel } from "../lib/jobs/attach-next-reel";
import { ContinueLater } from "../lib/cloudflare/budget";

const BUDGET = Symbol.for("openreply.subrequest-budget");
const globals = globalThis as Record<symbol, unknown>;
let left = 1000;

/** The budget falls by `cost` each time `spend` is called. */
function stubBudget(start: number) {
  left = start;
  globals[BUDGET] = () => ({ limit: 1000, used: 1000 - left, remaining: () => left });
}

const accounts = ["acc_1", "acc_2", "acc_3"].map((id) => ({
  id,
  workspaceId: "ws_1",
  username: id,
  instagramId: `ig_${id}`,
  accessToken: `tok_${id}`,
}));

/** findMany honouring { id: { gt } } and id order, as the jobs ask for. */
function accountsAfter({ where }: { where: { id?: { gt: string } } }) {
  const after = where.id?.gt;
  return accounts.filter((a) => after === undefined || a.id > after);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  mockPrisma.workspace.updateMany.mockResolvedValue({ count: 0 });
  mockPrisma.instagramAccount.findMany.mockImplementation(async (args) => accountsAfter(args));
  mockPrisma.instagramAccount.update.mockResolvedValue({});
  mockPrisma.operationalEvent.create.mockResolvedValue({});
  mockPrisma.followerSnapshot.count.mockResolvedValue(5);
  mockRefreshLongLivedToken.mockImplementation(async () => {
    left -= 3;
    return { accessToken: "new", expiresIn: 3600 };
  });
  mockGetUserInfo.mockImplementation(async () => {
    left -= 10;
    return { followers_count: 100 };
  });
  mockRecordFollowerSnapshot.mockResolvedValue(undefined);
});

afterEach(() => {
  delete globals[BUDGET];
});

describe("refreshTokens", () => {
  beforeEach(() => {
    vi.stubEnv("OUTBOUND_ENABLED", "true");
  });

  it("refreshes every due account in id order when nothing counts the budget", async () => {
    expect(await refreshTokens()).toMatchObject({ refreshed: 3, failed: 0 });
    expect(mockPrisma.instagramAccount.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { id: "asc" } })
    );
    expect(mockPrisma.instagramAccount.update.mock.calls.map(([a]) => a.where.id)).toEqual([
      "acc_1",
      "acc_2",
      "acc_3",
    ]);
  });

  it("stops with the last account done as the cursor, and resumes after it", async () => {
    stubBudget(5);

    const stopped = await refreshTokens().catch((error) => error);
    expect(stopped).toBeInstanceOf(ContinueLater);
    expect((stopped as ContinueLater).cursor).toBe("acc_1");
    expect(mockPrisma.instagramAccount.update).toHaveBeenCalledTimes(1);

    stubBudget(1000);
    expect(await refreshTokens("acc_1")).toMatchObject({ refreshed: 2 });
    expect(mockPrisma.instagramAccount.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { gt: "acc_1" } }),
      })
    );
    expect(mockPrisma.instagramAccount.update.mock.calls.map(([a]) => a.where.id)).toEqual([
      "acc_1",
      "acc_2",
      "acc_3",
    ]);
  });

  it("always finishes one account, even with no budget left", async () => {
    stubBudget(0);
    const stopped = await refreshTokens().catch((error) => error);
    expect((stopped as ContinueLater).cursor).toBe("acc_1");
    expect(mockRefreshLongLivedToken).toHaveBeenCalledTimes(1);
  });

  it("moves past an account whose refresh fails, recording it", async () => {
    mockRefreshLongLivedToken.mockRejectedValueOnce(new Error("expired"));
    expect(await refreshTokens()).toMatchObject({ refreshed: 2, failed: 1 });
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        source: "TOKEN_REFRESH",
        message: "Token refresh failed for @acc_1: expired",
      }),
    });
  });

  it("only resets usage while outbound writes are off", async () => {
    vi.stubEnv("OUTBOUND_ENABLED", "");
    mockPrisma.workspace.updateMany.mockResolvedValue({ count: 2 });

    expect(await refreshTokens()).toEqual({
      refreshed: 0,
      failed: 0,
      workspacesReset: 2,
      skipped: "outbound_disabled",
    });
    expect(mockPrisma.instagramAccount.findMany).not.toHaveBeenCalled();
    expect(mockRefreshLongLivedToken).not.toHaveBeenCalled();
  });
});

describe("snapshotFollowers", () => {
  it("stops with the last account done as the cursor, and resumes after it", async () => {
    stubBudget(15);

    const stopped = await snapshotFollowers().catch((error) => error);
    expect(stopped).toBeInstanceOf(ContinueLater);
    expect((stopped as ContinueLater).cursor).toBe("acc_1");
    expect(mockRecordFollowerSnapshot).toHaveBeenCalledTimes(1);

    stubBudget(1000);
    expect(await snapshotFollowers("acc_1")).toMatchObject({ accounts: 2, recorded: 2 });
    expect(mockRecordFollowerSnapshot.mock.calls.map(([id]) => id)).toEqual([
      "acc_1",
      "acc_2",
      "acc_3",
    ]);
  });

  it("counts an account without a follower total as done, so the cursor moves past it", async () => {
    stubBudget(5);
    mockGetUserInfo.mockResolvedValueOnce({});

    const stopped = await snapshotFollowers().catch((error) => error);
    expect((stopped as ContinueLater).cursor).toBe("acc_1");
  });
});

describe("attachNextReel", () => {
  const created = new Date("2026-11-20T00:00:00Z");
  const campaign = (id: string, accountId: string) => ({
    id,
    instagramAccountId: accountId,
    createdAt: created,
    instagramAccount: { id: accountId, accessToken: `tok_${accountId}` },
  });

  beforeEach(() => {
    // Not in id order, to show the job sorts them.
    mockPrisma.automation.findMany.mockResolvedValue([
      campaign("a3", "acc_3"),
      campaign("a1", "acc_1"),
      campaign("a2", "acc_2"),
    ]);
    mockGetUserMedia.mockImplementation(async () => {
      left -= 7;
      return [
        { id: "reel_1", media_product_type: "REELS", timestamp: "2026-11-21T00:00:00Z" },
      ];
    });
    mockPrisma.automation.updateMany.mockResolvedValue({ count: 1 });
  });

  it("binds every account's pending campaign in account id order", async () => {
    expect(await attachNextReel()).toEqual({ checked: 3, bound: 3, failedAccounts: 0 });
    expect(mockPrisma.automation.updateMany.mock.calls.map(([a]) => a.where.id)).toEqual([
      "a1",
      "a2",
      "a3",
    ]);
  });

  it("stops with the last account done as the cursor, and resumes after it", async () => {
    stubBudget(10);

    const stopped = await attachNextReel().catch((error) => error);
    expect(stopped).toBeInstanceOf(ContinueLater);
    expect((stopped as ContinueLater).cursor).toBe("acc_1");
    expect(mockGetUserMedia).toHaveBeenCalledTimes(1);

    stubBudget(1000);
    expect(await attachNextReel("acc_1")).toMatchObject({ checked: 2, bound: 2 });
    expect(mockPrisma.automation.updateMany.mock.calls.map(([a]) => a.where.id)).toEqual([
      "a1",
      "a2",
      "a3",
    ]);
  });
});
