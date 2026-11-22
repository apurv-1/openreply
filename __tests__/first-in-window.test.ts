/**
 * firstInWindow: one true per key per window, false when Redis fails.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { store, mockIncr, mockExpire } = vi.hoisted(() => {
  const store = new Map<string, number>();
  return {
    store,
    mockIncr: vi.fn(async (key: string) => {
      const next = (store.get(key) ?? 0) + 1;
      store.set(key, next);
      return next;
    }),
    mockExpire: vi.fn(async () => 1),
  };
});

vi.mock("@/lib/queue/client", () => ({
  getRedisConnection: () => ({ incr: mockIncr, expire: mockExpire }),
}));

import { firstInWindow } from "../lib/ops/first-in-window";

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-22T10:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("firstInWindow", () => {
  it("returns true once per window and sets a TTL of twice the window", async () => {
    expect(await firstInWindow("ops:test", 600)).toBe(true);
    expect(await firstInWindow("ops:test", 600)).toBe(false);
    expect(await firstInWindow("ops:test", 600)).toBe(false);

    const bucket = Math.floor(Date.now() / 1000 / 600);
    expect(mockIncr).toHaveBeenCalledWith(`ops:test:${bucket}`);
    expect(mockExpire).toHaveBeenCalledTimes(1);
    expect(mockExpire).toHaveBeenCalledWith(`ops:test:${bucket}`, 1200);
  });

  it("returns true again in the next window", async () => {
    expect(await firstInWindow("ops:test", 600)).toBe(true);
    vi.setSystemTime(new Date("2026-11-22T10:10:00Z"));
    expect(await firstInWindow("ops:test", 600)).toBe(true);
  });

  it("keeps separate keys apart", async () => {
    expect(await firstInWindow("ops:a", 600)).toBe(true);
    expect(await firstInWindow("ops:b", 600)).toBe(true);
  });

  it("returns false when Redis fails", async () => {
    mockIncr.mockRejectedValueOnce(new Error("connection refused"));
    expect(await firstInWindow("ops:test", 600)).toBe(false);
  });

  it("still returns true when only the EXPIRE fails", async () => {
    mockExpire.mockRejectedValueOnce(new Error("connection reset"));
    expect(await firstInWindow("ops:test", 600)).toBe(true);
  });
});
