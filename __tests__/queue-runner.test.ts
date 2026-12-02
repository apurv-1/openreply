/**
 * The queue runner: per-id lease and done marker, DM retries with backoff,
 * and ContinueLater, against an in-memory Coordinator.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { DmQueueJob, QueueEnvelope, ScheduledJob } from "../lib/queue/types";
import { FakeCoordinator } from "./helpers/fake-coordinator";

const {
  scopes,
  mockProcessDmJob,
  mockRecordDmJobFailure,
  mockRunScheduledJob,
  mockRecordScheduledJobFailure,
  mockRecordJobHeartbeat,
  mockEnqueueDm,
  mockEnqueueScheduled,
} = vi.hoisted(() => ({
  scopes: new Map<string, unknown>(),
  mockProcessDmJob: vi.fn(),
  mockRecordDmJobFailure: vi.fn(),
  mockRunScheduledJob: vi.fn(),
  mockRecordScheduledJobFailure: vi.fn(),
  mockRecordJobHeartbeat: vi.fn(),
  mockEnqueueDm: vi.fn(),
  mockEnqueueScheduled: vi.fn(),
}));

vi.mock("@/lib/cloudflare/coordinator", async () => {
  const { FakeCoordinator } = await import("./helpers/fake-coordinator");
  return {
    coordinator: (scope: string) => {
      if (!scopes.has(scope)) scopes.set(scope, new FakeCoordinator());
      return scopes.get(scope);
    },
  };
});
vi.mock("../lib/queue/dm-worker", () => ({
  processDmJob: mockProcessDmJob,
  recordDmJobFailure: mockRecordDmJobFailure,
}));
vi.mock("@/lib/jobs/run", () => ({
  runScheduledJob: mockRunScheduledJob,
  recordScheduledJobFailure: mockRecordScheduledJobFailure,
}));
vi.mock("@/lib/ops/worker-health", () => ({
  recordJobHeartbeat: mockRecordJobHeartbeat,
}));
vi.mock("../lib/queue/client", () => ({
  enqueueDm: mockEnqueueDm,
  enqueueScheduled: mockEnqueueScheduled,
}));

import { runQueueMessage, LEASE_MS } from "../lib/queue/runner";
import { ContinueLater } from "../lib/cloudflare/budget";

const MINUTE = 60_000;

const dmJob: DmQueueJob = {
  name: "process-comment",
  data: {
    instagramAccountId: "ig_1",
    commentId: "c_1",
    commentText: "LINK",
    commenterId: "u_1",
    mediaId: "m_1",
  },
};

function dm(attempt = 1): QueueEnvelope<DmQueueJob> {
  return { id: "comment_ig_1_c_1", attempt, job: dmJob };
}

function jobs(queue = "dm"): FakeCoordinator {
  const scope = `jobs:${queue}`;
  if (!scopes.has(scope)) scopes.set(scope, new FakeCoordinator());
  return scopes.get(scope) as FakeCoordinator;
}

beforeEach(() => {
  vi.clearAllMocks();
  scopes.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-22T10:00:00Z"));
  mockProcessDmJob.mockResolvedValue(undefined);
  mockRunScheduledJob.mockResolvedValue(undefined);
  mockRecordDmJobFailure.mockResolvedValue(undefined);
  mockRecordJobHeartbeat.mockResolvedValue(undefined);
  mockEnqueueDm.mockResolvedValue(undefined);
  mockEnqueueScheduled.mockResolvedValue(undefined);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("runQueueMessage", () => {
  it("runs the job, marks it done for a week and releases the lease", async () => {
    expect(await runQueueMessage("dm", dm())).toBe("done");

    // attemptsMade counts the failed tries before this one.
    expect(mockProcessDmJob).toHaveBeenCalledWith("comment_ig_1_c_1", dmJob, 0);
    expect(jobs().put).toHaveBeenCalledWith(
      "done:comment_ig_1_c_1",
      "1",
      7 * 24 * 60 * MINUTE
    );
    expect(jobs().acquire).toHaveBeenCalledWith(
      "lease:comment_ig_1_c_1",
      expect.any(String),
      LEASE_MS
    );
    expect(await jobs().get("lease:comment_ig_1_c_1")).toBeNull();
    expect(mockEnqueueDm).not.toHaveBeenCalled();
    expect(mockRecordJobHeartbeat).toHaveBeenCalledWith("dm");
  });

  it("drops a job that already succeeded", async () => {
    expect(await runQueueMessage("dm", dm())).toBe("done");
    mockProcessDmJob.mockClear();

    expect(await runQueueMessage("dm", dm())).toBe("duplicate");
    expect(mockProcessDmJob).not.toHaveBeenCalled();
    expect(mockEnqueueDm).not.toHaveBeenCalled();
  });

  it("runs the same id again once the done marker expires", async () => {
    await runQueueMessage("dm", dm());
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * MINUTE + 1);

    expect(await runQueueMessage("dm", dm())).toBe("done");
    expect(mockProcessDmJob).toHaveBeenCalledTimes(2);
  });

  it("sends a copy back in 5 minutes while another consumer holds the id", async () => {
    await jobs().acquire("lease:comment_ig_1_c_1", "other-consumer", LEASE_MS);

    expect(await runQueueMessage("dm", dm(2))).toBe("busy");
    expect(mockProcessDmJob).not.toHaveBeenCalled();
    expect(mockEnqueueDm).toHaveBeenCalledWith(dmJob, {
      id: "comment_ig_1_c_1",
      attempt: 2,
      delayMs: 5 * MINUTE,
    });
    // The other consumer keeps its lease.
    expect(await jobs().get("lease:comment_ig_1_c_1")).toBe("other-consumer");
  });

  it("runs once a dead consumer's lease has run out", async () => {
    await jobs().acquire("lease:comment_ig_1_c_1", "dead-consumer", LEASE_MS);
    vi.setSystemTime(Date.now() + LEASE_MS);

    expect(await runQueueMessage("dm", dm())).toBe("done");
  });

  it("retries a first failure as attempt 2 after 5 minutes", async () => {
    mockProcessDmJob.mockRejectedValue(new Error("Meta 500"));

    expect(await runQueueMessage("dm", dm(1))).toBe("retry_scheduled");
    expect(mockEnqueueDm).toHaveBeenCalledWith(dmJob, {
      id: "comment_ig_1_c_1",
      attempt: 2,
      delayMs: 5 * MINUTE,
    });
    expect(mockRecordDmJobFailure).not.toHaveBeenCalled();
    expect(await jobs().get("done:comment_ig_1_c_1")).toBeNull();
    expect(await jobs().get("lease:comment_ig_1_c_1")).toBeNull();
  });

  it("retries a second failure as attempt 3 after 15 minutes", async () => {
    mockProcessDmJob.mockRejectedValue(new Error("Meta 500"));

    expect(await runQueueMessage("dm", dm(2))).toBe("retry_scheduled");
    expect(mockProcessDmJob).toHaveBeenCalledWith("comment_ig_1_c_1", dmJob, 1);
    expect(mockEnqueueDm).toHaveBeenCalledWith(dmJob, {
      id: "comment_ig_1_c_1",
      attempt: 3,
      delayMs: 15 * MINUTE,
    });
  });

  it("records the failure after the third attempt and sends nothing more", async () => {
    const error = new Error("Meta 500");
    mockProcessDmJob.mockRejectedValue(error);

    expect(await runQueueMessage("dm", dm(3))).toBe("failed");
    expect(mockEnqueueDm).not.toHaveBeenCalled();
    expect(mockRecordDmJobFailure).toHaveBeenCalledWith(
      "comment_ig_1_c_1",
      dmJob,
      3,
      error
    );
    expect(await jobs().get("lease:comment_ig_1_c_1")).toBeNull();
    expect(await jobs().get("done:comment_ig_1_c_1")).toBeNull();
  });

  it("wraps a thrown non-Error before recording it", async () => {
    mockProcessDmJob.mockRejectedValue("plain string");

    expect(await runQueueMessage("dm", dm(3))).toBe("failed");
    const recorded = mockRecordDmJobFailure.mock.calls[0][3] as Error;
    expect(recorded).toBeInstanceOf(Error);
    expect(recorded.message).toBe("plain string");
  });

  it("sends the same attempt again at once on ContinueLater", async () => {
    mockProcessDmJob.mockRejectedValue(new ContinueLater("more campaigns"));

    expect(await runQueueMessage("dm", dm(2))).toBe("continued");
    expect(mockEnqueueDm).toHaveBeenCalledWith(dmJob, {
      id: "comment_ig_1_c_1",
      attempt: 2,
      delayMs: 0,
    });
    expect(mockRecordDmJobFailure).not.toHaveBeenCalled();
    expect(await jobs().get("done:comment_ig_1_c_1")).toBeNull();
    // The continuation can take the lease straight away.
    expect(await jobs().get("lease:comment_ig_1_c_1")).toBeNull();
  });

  it("releases the lease even when the retry cannot be sent", async () => {
    mockProcessDmJob.mockRejectedValue(new Error("Meta 500"));
    mockEnqueueDm.mockRejectedValue(new Error("queue down"));

    await expect(runQueueMessage("dm", dm(1))).rejects.toThrow("queue down");
    expect(jobs().release).toHaveBeenCalledTimes(1);
    expect(await jobs().get("lease:comment_ig_1_c_1")).toBeNull();
  });

  it("releases the lease with the owner it acquired with", async () => {
    await runQueueMessage("dm", dm());
    const owner = jobs().acquire.mock.calls[0][1];
    expect(jobs().release).toHaveBeenCalledWith("lease:comment_ig_1_c_1", owner);
  });

  it("counts a finished job as done when its done marker cannot be written", async () => {
    mockProcessDmJob.mockResolvedValue(undefined);
    vi.spyOn(jobs(), "put").mockRejectedValue(new Error("coordinator down"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    expect(await runQueueMessage("dm", dm())).toBe("done");
    expect(mockEnqueueDm).not.toHaveBeenCalled();
    expect(mockRecordDmJobFailure).not.toHaveBeenCalled();
    expect(await jobs().get("lease:comment_ig_1_c_1")).toBeNull();
  });

  it("still answers when the heartbeat cannot be written", async () => {
    mockRecordJobHeartbeat.mockRejectedValue(new Error("ops down"));
    expect(await runQueueMessage("dm", dm())).toBe("done");
  });

  it("keeps the dm and jobs queues in separate scopes", async () => {
    await runQueueMessage("dm", dm());
    const scheduled: QueueEnvelope<ScheduledJob> = {
      id: "comment_ig_1_c_1",
      attempt: 1,
      job: { name: "refresh-tokens" },
    };

    expect(await runQueueMessage("jobs", scheduled)).toBe("done");
    expect(mockRunScheduledJob).toHaveBeenCalledWith("comment_ig_1_c_1", {
      name: "refresh-tokens",
    });
  });

  it("tries a scheduled job once and records its failure", async () => {
    const error = new Error("token refresh failed");
    mockRunScheduledJob.mockRejectedValue(error);
    const scheduled: QueueEnvelope<ScheduledJob> = {
      id: "refresh-tokens:2026-11-22T10",
      attempt: 1,
      job: { name: "refresh-tokens" },
    };

    expect(await runQueueMessage("jobs", scheduled)).toBe("failed");
    expect(mockEnqueueScheduled).not.toHaveBeenCalled();
    expect(mockRecordScheduledJobFailure).toHaveBeenCalledWith(
      "refresh-tokens:2026-11-22T10",
      { name: "refresh-tokens" },
      error
    );
    expect(await jobs("jobs").get("lease:refresh-tokens:2026-11-22T10")).toBeNull();
  });

  it("continues a scheduled job on the jobs queue", async () => {
    mockRunScheduledJob.mockRejectedValue(new ContinueLater("budget"));
    const scheduled: QueueEnvelope<ScheduledJob> = {
      id: "sweep_1",
      attempt: 1,
      job: {
        name: "youtube-campaign",
        data: { automationId: "a_1", sweepId: "s_1", sweptAt: "2026-11-22T10:00:00.000Z" },
      },
    };

    expect(await runQueueMessage("jobs", scheduled)).toBe("continued");
    expect(mockEnqueueScheduled).toHaveBeenCalledWith(scheduled.job, {
      id: "sweep_1",
      attempt: 1,
      delayMs: 0,
    });
    expect(mockEnqueueDm).not.toHaveBeenCalled();
  });
});
