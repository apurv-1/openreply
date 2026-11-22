/**
 * The daily YouTube quota budget, with an in-memory stand-in for Redis that
 * runs the reserve script's logic.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { store, fakeRedis } = vi.hoisted(() => {
  const store = new Map<string, string>();
  const fakeRedis = {
    eval: vi.fn(
      async (_script: string, _keys: number, key: string, units: number, cap: number) => {
        const used = Number(store.get(key) ?? "0");
        if (used + Number(units) > Number(cap)) return 0;
        store.set(key, String(used + Number(units)));
        return 1;
      }
    ),
    set: vi.fn(async (key: string, value: string | number, ...args: unknown[]) => {
      if (args.includes("NX") && store.has(key)) return null;
      store.set(key, String(value));
      return "OK";
    }),
  };
  return { store, fakeRedis };
});

vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => fakeRedis }));

import {
  exhaustDay,
  firstCapOfDay,
  quotaDay,
  reserveUnits,
} from "../lib/youtube/quota";

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("quotaDay", () => {
  it("follows Pacific time, not UTC", () => {
    // 07:59 UTC on 22 Nov is 23:59 on 21 Nov in Los Angeles (PST, UTC-8).
    expect(quotaDay(new Date("2026-11-22T07:59:00Z"))).toBe("2026-11-21");
    expect(quotaDay(new Date("2026-11-22T08:00:00Z"))).toBe("2026-11-22");
    // UTC midnight does not change the day.
    expect(quotaDay(new Date("2026-11-22T23:59:00Z"))).toBe("2026-11-22");
    expect(quotaDay(new Date("2026-11-23T00:01:00Z"))).toBe("2026-11-22");
  });

  it("handles daylight saving time (PDT, UTC-7)", () => {
    expect(quotaDay(new Date("2026-07-01T06:59:00Z"))).toBe("2026-06-30");
    expect(quotaDay(new Date("2026-07-01T07:00:00Z"))).toBe("2026-07-01");
  });
});

describe("reserveUnits", () => {
  const now = new Date("2026-11-22T12:00:00Z");

  it("refuses a reservation that would pass the cap", async () => {
    vi.stubEnv("YOUTUBE_DAILY_QUOTA_CAP", "100");
    expect(await reserveUnits(50, now)).toBe(true);
    expect(await reserveUnits(50, now)).toBe(true);
    expect(await reserveUnits(1, now)).toBe(false);
    expect(store.get("yt:quota:2026-11-22")).toBe("100");
  });

  it("defaults to a cap of 8000", async () => {
    expect(await reserveUnits(8000, now)).toBe(true);
    expect(await reserveUnits(1, now)).toBe(false);
  });

  it("starts a new count on the next Pacific day", async () => {
    vi.stubEnv("YOUTUBE_DAILY_QUOTA_CAP", "50");
    expect(await reserveUnits(50, now)).toBe(true);
    expect(await reserveUnits(50, new Date("2026-11-23T09:00:00Z"))).toBe(true);
  });

  it("refuses everything after exhaustDay", async () => {
    await exhaustDay(now);
    expect(await reserveUnits(1, now)).toBe(false);
  });
});

describe("firstCapOfDay", () => {
  it("is true once per day", async () => {
    const now = new Date("2026-11-22T12:00:00Z");
    expect(await firstCapOfDay(now)).toBe(true);
    expect(await firstCapOfDay(now)).toBe(false);
    expect(await firstCapOfDay(new Date("2026-11-23T12:00:00Z"))).toBe(true);
  });
});
