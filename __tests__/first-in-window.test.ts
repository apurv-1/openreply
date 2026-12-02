/**
 * firstInWindow: one true per key per window, false when the Coordinator fails.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fakeCoordinator, resetCoordinators } from "./helpers/fake-coordinator";

vi.mock("@/lib/cloudflare/env", async () =>
  (await import("./helpers/fake-coordinator")).fakeEnvModule()
);
vi.mock("@/lib/db/client", () => ({ prisma: {} }));

import { firstInWindow } from "../lib/ops/first-in-window";

beforeEach(() => {
  resetCoordinators();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-22T10:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("firstInWindow", () => {
  it("returns true once per window and keeps the key for twice the window", async () => {
    expect(await firstInWindow("ops:test", 600)).toBe(true);
    expect(await firstInWindow("ops:test", 600)).toBe(false);
    expect(await firstInWindow("ops:test", 600)).toBe(false);

    const bucket = Math.floor(Date.now() / 1000 / 600);
    const ops = fakeCoordinator("ops");
    expect(ops.putIfAbsent).toHaveBeenCalledTimes(3);
    expect(ops.putIfAbsent).toHaveBeenCalledWith(`ops:test:${bucket}`, "1", 1_200_000);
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

  it("returns false when the Coordinator fails", async () => {
    fakeCoordinator("ops").putIfAbsent.mockRejectedValueOnce(
      new Error("Durable Object reset")
    );
    expect(await firstInWindow("ops:test", 600)).toBe(false);
  });
});
