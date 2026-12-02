/**
 * Whether the background side of openreply is running.
 *
 * On Cloudflare there is no long-running worker to send heartbeats. Instead
 * the cron tick and each queue consumer record when they last ran, in the
 * "ops" Coordinator. The tick runs every 15 minutes whatever else happens, so
 * it is the health signal; the queue times show when work last went through.
 */

import { coordinator } from "@/lib/cloudflare/coordinator";
import { prisma } from "@/lib/db/client";
import type { QueueName } from "@/lib/queue/types";

export const OPS_SCOPE = "ops";
const HEARTBEAT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// Three missed ticks of the 15-minute cron.
const CRON_STALE_MS = 50 * 60 * 1000;

export type HeartbeatSource = "cron" | QueueName;

export function heartbeatKey(source: HeartbeatSource): string {
  return `heartbeat:${source}`;
}

export async function recordJobHeartbeat(source: HeartbeatSource): Promise<void> {
  await coordinator(OPS_SCOPE).put(
    heartbeatKey(source),
    new Date().toISOString(),
    HEARTBEAT_TTL_MS
  );
}

export interface WorkerHealth {
  healthy: boolean;
  /** Age of the last cron tick. */
  ageMs: number | null;
  heartbeat: { checkedAt: string } | null;
  lastRuns: Record<HeartbeatSource, string | null>;
}

export async function getWorkerHealth(): Promise<WorkerHealth> {
  // One request, because each Durable Object request counts against a daily cap.
  const [cron, dm, jobs] = await coordinator(OPS_SCOPE).getMany([
    heartbeatKey("cron"),
    heartbeatKey("dm"),
    heartbeatKey("jobs"),
  ]);
  const ageMs = cron ? Date.now() - Date.parse(cron) : null;
  return {
    healthy: ageMs !== null && ageMs <= CRON_STALE_MS,
    ageMs,
    heartbeat: cron ? { checkedAt: cron } : null,
    lastRuns: { cron, dm, jobs },
  };
}

export interface WorkerAlert {
  level: "warning" | "error";
  message: string;
  jobId?: string;
  commentId?: string;
  createdAt: string;
}

/** The latest job failures, from the events the job runner records. */
export async function getWorkerAlerts(limit = 10): Promise<WorkerAlert[]> {
  const events = await prisma.operationalEvent.findMany({
    where: { source: "WORKER", level: { in: ["ERROR", "WARNING"] } },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: { level: true, message: true, payload: true, createdAt: true },
  });
  return events.map((event) => {
    const payload =
      event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
        ? (event.payload as Record<string, unknown>)
        : {};
    return {
      level: event.level === "ERROR" ? "error" : "warning",
      message: event.message,
      jobId: typeof payload.jobId === "string" ? payload.jobId : undefined,
      commentId: typeof payload.commentId === "string" ? payload.commentId : undefined,
      createdAt: event.createdAt.toISOString(),
    };
  });
}
