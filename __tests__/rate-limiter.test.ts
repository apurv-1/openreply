/**
 * Rate Limiter — Unit Tests
 *
 * Tests the hourly private-reply cap enforcement against an in-memory
 * Coordinator with the Durable Object's reserve semantics.
 * Assertions derive from RATE_LIMIT_MAX so they survive a change to the cap.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fakeCoordinator, resetCoordinators } from "./helpers/fake-coordinator";

vi.mock("@/lib/cloudflare/env", async () =>
  (await import("./helpers/fake-coordinator")).fakeEnvModule()
);

import {
  getCurrentDMCount,
  reserveDMSlot,
  RATE_LIMIT_MAX,
  REQUEUE_DELAY_MS,
} from "../lib/utils/rate-limiter";

/** Fills the account's hourly counter to `count` without going through the API. */
async function fill(account: string, count: number) {
  await fakeCoordinator(`rate:dm:${account}`).reserve(
    "private-replies",
    count,
    RATE_LIMIT_MAX,
    3_600_000
  );
}

beforeEach(() => {
  resetCoordinators();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-22T10:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("reserveDMSlot", () => {
  it("should reserve a slot in the account's own scope when below the hourly cap", async () => {
    await fill("account_123", 50);

    const result = await reserveDMSlot("account_123");

    expect(fakeCoordinator("rate:dm:account_123").reserve).toHaveBeenLastCalledWith(
      "private-replies",
      1,
      RATE_LIMIT_MAX,
      3_600_000
    );
    expect(result).toEqual({
      allowed: true,
      currentCount: 51,
      remainingDMs: RATE_LIMIT_MAX - 51,
      shouldRequeue: false,
      requeueDelayMs: 0,
      shouldSkip: false,
      reserved: true,
    });
  });

  it("should allow the first send of the hour", async () => {
    const result = await reserveDMSlot("account_123");

    expect(result.allowed).toBe(true);
    expect(result.currentCount).toBe(1);
    expect(result.remainingDMs).toBe(RATE_LIMIT_MAX - 1);
  });

  it("should hand out exactly the cap and then refuse", async () => {
    await fill("account_123", RATE_LIMIT_MAX - 1);

    expect((await reserveDMSlot("account_123")).reserved).toBe(true);
    const denied = await reserveDMSlot("account_123");
    expect(denied.reserved).toBe(false);
    expect(await getCurrentDMCount("account_123")).toBe(RATE_LIMIT_MAX);
  });

  it("should recommend requeue when the reserve is denied", async () => {
    await fill("account_123", RATE_LIMIT_MAX);

    const result = await reserveDMSlot("account_123", 0);

    expect(result.allowed).toBe(false);
    expect(result.reserved).toBe(false);
    expect(result.currentCount).toBe(RATE_LIMIT_MAX);
    expect(result.remainingDMs).toBe(0);
    expect(result.shouldRequeue).toBe(true);
    expect(result.requeueDelayMs).toBe(REQUEUE_DELAY_MS);
    expect(result.shouldSkip).toBe(false);
  });

  it("should still requeue on the second and third denials", async () => {
    await fill("account_123", RATE_LIMIT_MAX);

    for (const attempt of [1, 2]) {
      const result = await reserveDMSlot("account_123", attempt);
      expect(result.shouldRequeue).toBe(true);
      expect(result.shouldSkip).toBe(false);
    }
  });

  it("should skip after max requeue attempts", async () => {
    await fill("account_123", RATE_LIMIT_MAX);

    const result = await reserveDMSlot("account_123", 3);

    expect(result.allowed).toBe(false);
    expect(result.shouldRequeue).toBe(false);
    expect(result.requeueDelayMs).toBe(0);
    expect(result.shouldSkip).toBe(true);
  });

  it("should keep accounts apart", async () => {
    await fill("account_123", RATE_LIMIT_MAX);

    expect((await reserveDMSlot("account_456")).reserved).toBe(true);
  });

  it("should open a new window an hour after the first send", async () => {
    await fill("account_123", RATE_LIMIT_MAX);
    expect((await reserveDMSlot("account_123")).reserved).toBe(false);

    vi.setSystemTime(new Date("2026-11-22T11:00:00Z"));
    const result = await reserveDMSlot("account_123");
    expect(result.reserved).toBe(true);
    expect(result.currentCount).toBe(1);
  });
});

describe("getCurrentDMCount", () => {
  it("should read the current hour's count, 0 when nothing was sent", async () => {
    expect(await getCurrentDMCount("account_123")).toBe(0);
    await reserveDMSlot("account_123");
    await reserveDMSlot("account_123");
    expect(await getCurrentDMCount("account_123")).toBe(2);
  });
});
