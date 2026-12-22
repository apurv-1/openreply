/**
 * Rate limiter unit tests with a mocked Redis: the calls it makes. The scripts
 * themselves run inside Redis.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockEval, mockDel, mockExists } = vi.hoisted(() => ({
  mockEval: vi.fn(),
  mockDel: vi.fn(),
  mockExists: vi.fn(),
}));

vi.mock("ioredis", () => {
  const MockRedis = vi.fn().mockImplementation(function (
    this: Record<string, unknown>
  ) {
    this.eval = mockEval;
    this.del = mockDel;
    this.exists = mockExists;
    return this;
  });
  return { default: MockRedis };
});

vi.stubEnv("REDIS_URL", "redis://localhost:6379");

import {
  DM_INTERVAL_MS,
  FIRST_PAUSE_MS,
  MAX_PAUSE_MS,
  pauseDMs,
  recordDMAccepted,
  reserveDMSlot,
} from "../lib/utils/rate-limiter";

const NOW = new Date("2026-12-22T17:00:00.000Z").getTime();

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("reserveDMSlot", () => {
  it.each([
    ["a new turn", undefined, ""],
    ["the turn it waited for", NOW - 90_000, NOW - 90_000],
  ])("asks with %s", async (_name, turn, sent) => {
    mockEval.mockResolvedValue(NOW + 72_000);

    expect(await reserveDMSlot("account_123", turn)).toBe(NOW + 72_000);
    expect(mockEval).toHaveBeenCalledWith(
      expect.any(String),
      3,
      "rate:dm:next:account_123",
      "rate:dm:pause:account_123",
      "rate:dm:last:account_123",
      NOW,
      DM_INTERVAL_MS,
      sent
    );
  });
});

describe("reserveDMSlot, when the DM may go now", () => {
  it("returns null, which only the script can decide", async () => {
    mockEval.mockResolvedValue(0);
    expect(await reserveDMSlot("account_123")).toBeNull();
  });
});

describe("pauseDMs", () => {
  it("returns when sending resumes", async () => {
    mockEval.mockResolvedValue(NOW + FIRST_PAUSE_MS);

    expect(await pauseDMs("account_123")).toBe(NOW + FIRST_PAUSE_MS);
    expect(mockEval).toHaveBeenCalledWith(
      expect.any(String),
      2,
      "rate:dm:pause:account_123",
      "rate:dm:pauses:account_123",
      NOW,
      FIRST_PAUSE_MS,
      MAX_PAUSE_MS,
      expect.any(Number)
    );
  });
});

describe("recordDMAccepted", () => {
  it("forgets earlier pauses", async () => {
    mockExists.mockResolvedValue(0);
    await recordDMAccepted("account_123");
    expect(mockDel).toHaveBeenCalledWith("rate:dm:pauses:account_123");
  });

  it("keeps them while a pause is running", async () => {
    mockExists.mockResolvedValue(1);
    await recordDMAccepted("account_123");
    expect(mockDel).not.toHaveBeenCalled();
  });
});
