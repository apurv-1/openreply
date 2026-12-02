/**
 * The daily YouTube quota budget, against an in-memory Coordinator with the
 * Durable Object's reserve semantics.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fakeCoordinator, resetCoordinators } from "./helpers/fake-coordinator";

vi.mock("@/lib/cloudflare/env", async () =>
  (await import("./helpers/fake-coordinator")).fakeEnvModule()
);

import {
  exhaustDay,
  firstCapOfDay,
  quotaDay,
  reserveUnits,
} from "../lib/youtube/quota";

beforeEach(() => {
  resetCoordinators();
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
    expect(await fakeCoordinator("yt-quota").count("used:2026-11-22")).toBe(100);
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
