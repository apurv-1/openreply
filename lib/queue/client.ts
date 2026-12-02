/**
 * Sending jobs to the Cloudflare Queues. See lib/queue/types.ts for the jobs
 * and lib/queue/runner.ts for how they are consumed.
 */

import { cloudflareEnv } from "@/lib/cloudflare/env";
import type { DmQueueJob, QueueEnvelope, ScheduledJob } from "./types";

export type {
  CommentSource,
  DmQueueJob,
  ProcessCommentJob,
  ProcessPostbackJob,
  ScheduledJob,
} from "./types";

export const POSTBACK_JOB_NAME = "process-postback";

// Cloudflare caps a message's delay at 24 hours.
const MAX_DELAY_SECONDS = 24 * 60 * 60;

function delaySeconds(delayMs = 0): number {
  return Math.min(MAX_DELAY_SECONDS, Math.max(0, Math.ceil(delayMs / 1000)));
}

export interface EnqueueOptions {
  /** Deduplication id, like a BullMQ jobId. */
  id: string;
  delayMs?: number;
  /** Failed tries so far plus one. New jobs start at 1. */
  attempt?: number;
  /** Where a continued job resumes (ContinueLater). */
  cursor?: string;
  /** Continuations so far, carried so a chain of them stays bounded. */
  continuations?: number;
}

export async function enqueueDm(job: DmQueueJob, options: EnqueueOptions): Promise<void> {
  const body: QueueEnvelope<DmQueueJob> = {
    id: options.id,
    attempt: options.attempt ?? 1,
    job,
    ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
    ...(options.continuations ? { continuations: options.continuations } : {}),
  };
  await cloudflareEnv().DM_QUEUE.send(body, {
    delaySeconds: delaySeconds(options.delayMs),
  });
}

/** Sends several DM jobs in one call, so a webhook costs one subrequest. */
export async function enqueueDmBatch(
  items: { job: DmQueueJob; options: EnqueueOptions }[]
): Promise<void> {
  if (items.length === 0) return;
  // sendBatch takes at most 100 messages.
  for (let start = 0; start < items.length; start += 100) {
    await cloudflareEnv().DM_QUEUE.sendBatch(
      items.slice(start, start + 100).map(({ job, options }) => ({
        body: { id: options.id, attempt: options.attempt ?? 1, job },
        delaySeconds: delaySeconds(options.delayMs),
      }))
    );
  }
}

export async function enqueueScheduled(
  job: ScheduledJob,
  options: EnqueueOptions
): Promise<void> {
  const body: QueueEnvelope<ScheduledJob> = {
    id: options.id,
    attempt: options.attempt ?? 1,
    job,
    ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
    ...(options.continuations ? { continuations: options.continuations } : {}),
  };
  await cloudflareEnv().JOBS_QUEUE.send(body, {
    delaySeconds: delaySeconds(options.delayMs),
  });
}
