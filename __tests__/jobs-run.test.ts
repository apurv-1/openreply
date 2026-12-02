/**
 * runScheduledJob: hands the continuation cursor to each job, plans YouTube
 * sweeps, and skips the YouTube jobs while outbound writes are off.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const {
  mockAttachNextReel,
  mockRefreshTokens,
  mockSnapshotFollowers,
  mockDue,
  mockSweep,
  mockSendBatch,
} = vi.hoisted(() => ({
  mockAttachNextReel: vi.fn(),
  mockRefreshTokens: vi.fn(),
  mockSnapshotFollowers: vi.fn(),
  mockDue: vi.fn(),
  mockSweep: vi.fn(),
  mockSendBatch: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: {} }));
vi.mock("@/lib/cloudflare/env", () => ({
  cloudflareEnv: () => ({ JOBS_QUEUE: { sendBatch: mockSendBatch } }),
}));
vi.mock("@/lib/youtube/poller", () => ({
  dueYouTubeCampaigns: mockDue,
  sweepYouTubeCampaign: mockSweep,
}));
vi.mock("../lib/jobs/attach-next-reel", () => ({ attachNextReel: mockAttachNextReel }));
vi.mock("../lib/jobs/refresh-tokens", () => ({ refreshTokens: mockRefreshTokens }));
vi.mock("../lib/jobs/snapshot-followers", () => ({ snapshotFollowers: mockSnapshotFollowers }));

import { runScheduledJob } from "../lib/jobs/run";

const NOW = new Date("2026-11-22T11:00:00Z");

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, "log").mockImplementation(() => {});
  mockDue.mockResolvedValue(["auto_1", "auto_2"]);
  mockSweep.mockResolvedValue({ polled: true });
  mockSendBatch.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("runScheduledJob", () => {
  it("passes the cursor to the account jobs", async () => {
    await runScheduledJob("a", { name: "attach-next-reel" }, "acc_1");
    await runScheduledJob("r", { name: "refresh-tokens" }, "acc_2");
    await runScheduledJob("s", { name: "snapshot-followers" });

    expect(mockAttachNextReel).toHaveBeenCalledWith("acc_1");
    expect(mockRefreshTokens).toHaveBeenCalledWith("acc_2");
    expect(mockSnapshotFollowers).toHaveBeenCalledWith(undefined);
  });

  describe("with outbound writes on", () => {
    beforeEach(() => {
      vi.stubEnv("OUTBOUND_ENABLED", "true");
    });

    it("queues one campaign job per due campaign, named after the sweep", async () => {
      await runScheduledJob("youtube-sweep:2026-11-22T11:00:00.000Z", { name: "youtube-sweep" });

      expect(mockDue).toHaveBeenCalledWith(NOW);
      expect(mockSendBatch).toHaveBeenCalledWith(
        ["auto_1", "auto_2"].map((automationId) => ({
          body: {
            id: `youtube-campaign:youtube-sweep:2026-11-22T11:00:00.000Z:${automationId}`,
            attempt: 1,
            job: {
              name: "youtube-campaign",
              data: {
                automationId,
                sweepId: "youtube-sweep:2026-11-22T11:00:00.000Z",
                sweptAt: NOW.toISOString(),
              },
            },
          },
        }))
      );
    });

    it("sweeps a campaign at the time its sweep was planned", async () => {
      vi.setSystemTime(new Date(NOW.getTime() + 10 * 60_000));
      await runScheduledJob("c", {
        name: "youtube-campaign",
        data: { automationId: "auto_1", sweepId: "s1", sweptAt: NOW.toISOString() },
      });
      expect(mockSweep).toHaveBeenCalledWith("auto_1", "s1", NOW);
    });
  });

  describe("with outbound writes off", () => {
    it("skips the sweep and any campaign job already queued", async () => {
      for (const value of ["", "false", "TRUE"]) {
        vi.stubEnv("OUTBOUND_ENABLED", value);
        await runScheduledJob("y", { name: "youtube-sweep" });
        await runScheduledJob("c", {
          name: "youtube-campaign",
          data: { automationId: "auto_1", sweepId: "s1", sweptAt: NOW.toISOString() },
        });
      }
      expect(mockDue).not.toHaveBeenCalled();
      expect(mockSendBatch).not.toHaveBeenCalled();
      expect(mockSweep).not.toHaveBeenCalled();
    });

    it("still runs the Instagram jobs", async () => {
      vi.stubEnv("OUTBOUND_ENABLED", "");
      await runScheduledJob("a", { name: "attach-next-reel" });
      expect(mockAttachNextReel).toHaveBeenCalled();
    });
  });
});
