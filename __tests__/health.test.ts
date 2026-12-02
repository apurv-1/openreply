/**
 * Worker health from the heartbeats in the "ops" Coordinator, and the public
 * /api/health route, which answers from a 30-second cache.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fakeCoordinator, resetCoordinators } from "./helpers/fake-coordinator";

const { mockQueryRaw } = vi.hoisted(() => ({ mockQueryRaw: vi.fn() }));

vi.mock("@/lib/db/client", () => ({ prisma: { $queryRaw: mockQueryRaw } }));
// vi.resetModules (for the route's module-level cache) would also reload the
// helper inside a mock factory, so the env reaches the test's own instances
// through a global instead.
const FAKE = Symbol.for("health-test.fake-coordinator");
(globalThis as Record<symbol, unknown>)[FAKE] = fakeCoordinator;
vi.mock("@/lib/cloudflare/env", () => ({
  cloudflareEnv: () => ({
    COORDINATOR: {
      getByName: (scope: string) =>
        (
          (globalThis as Record<symbol, unknown>)[
            Symbol.for("health-test.fake-coordinator")
          ] as (scope: string) => unknown
        )(scope),
    },
  }),
}));

const NOW = new Date("2026-11-22T11:00:00Z");
const MINUTE = 60_000;

async function beat(source: "cron" | "dm" | "jobs", ago: number) {
  await fakeCoordinator("ops").put(
    `heartbeat:${source}`,
    new Date(NOW.getTime() - ago).toISOString(),
    MINUTE * 60
  );
}

beforeEach(() => {
  resetCoordinators();
  vi.clearAllMocks();
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  mockQueryRaw.mockResolvedValue([{ 1: 1 }]);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("getWorkerHealth", () => {
  it("reads all three heartbeats in one request", async () => {
    const { getWorkerHealth } = await import("../lib/ops/worker-health");
    await beat("cron", 10 * MINUTE);
    await beat("dm", 2 * MINUTE);

    const health = await getWorkerHealth();

    expect(fakeCoordinator("ops").getMany).toHaveBeenCalledTimes(1);
    expect(fakeCoordinator("ops").getMany).toHaveBeenCalledWith([
      "heartbeat:cron",
      "heartbeat:dm",
      "heartbeat:jobs",
    ]);
    expect(fakeCoordinator("ops").get).not.toHaveBeenCalled();
    expect(health).toEqual({
      healthy: true,
      ageMs: 10 * MINUTE,
      heartbeat: { checkedAt: new Date(NOW.getTime() - 10 * MINUTE).toISOString() },
      lastRuns: {
        cron: new Date(NOW.getTime() - 10 * MINUTE).toISOString(),
        dm: new Date(NOW.getTime() - 2 * MINUTE).toISOString(),
        jobs: null,
      },
    });
  });

  it("is unhealthy after three missed cron ticks, or with no tick at all", async () => {
    const { getWorkerHealth } = await import("../lib/ops/worker-health");
    expect((await getWorkerHealth()).healthy).toBe(false);

    await beat("cron", 50 * MINUTE);
    expect((await getWorkerHealth()).healthy).toBe(true);
    await beat("cron", 50 * MINUTE + 1);
    expect((await getWorkerHealth()).healthy).toBe(false);
  });

  it("records a heartbeat with the current time", async () => {
    const { recordJobHeartbeat, getWorkerHealth } = await import("../lib/ops/worker-health");
    await recordJobHeartbeat("cron");
    expect((await getWorkerHealth()).ageMs).toBe(0);
  });
});

describe("GET /api/health", () => {
  it("answers ok with only states and ages", async () => {
    await beat("cron", MINUTE);
    const { GET } = await import("../app/api/health/route");

    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "ok",
      checks: { database: { status: "ok" }, worker: { healthy: true, ageMs: MINUTE } },
    });
  });

  it("answers from its cache for 30 seconds, then checks again", async () => {
    await beat("cron", MINUTE);
    const { GET } = await import("../app/api/health/route");

    await GET();
    vi.setSystemTime(NOW.getTime() + 29_999);
    const cachedRes = await GET();
    expect(cachedRes.status).toBe(200);
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
    expect(fakeCoordinator("ops").getMany).toHaveBeenCalledTimes(1);

    vi.setSystemTime(NOW.getTime() + 30_000);
    await GET();
    expect(mockQueryRaw).toHaveBeenCalledTimes(2);
    expect(fakeCoordinator("ops").getMany).toHaveBeenCalledTimes(2);
  });

  it("caches a degraded answer too, and hides the error", async () => {
    mockQueryRaw.mockRejectedValue(new Error("D1_ERROR: secret detail"));
    fakeCoordinator("ops").getMany.mockRejectedValue(new Error("DO down"));
    const { GET } = await import("../app/api/health/route");

    const res = await GET();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toEqual({
      status: "degraded",
      checks: {
        database: { status: "error", detail: "Database check failed" },
        worker: { healthy: false, ageMs: null },
      },
    });
    expect(JSON.stringify(body)).not.toContain("secret");

    expect((await GET()).status).toBe(503);
    expect(mockQueryRaw).toHaveBeenCalledTimes(1);
  });
});
