/**
 * Runs one queue message. cloudflare/worker.ts posts every message from both
 * queues to /api/internal/jobs, which calls runQueueMessage.
 *
 * Cloudflare Queues deliver at least once and know nothing of job ids, so this
 * gives each message the guarantees BullMQ gave on the Mac:
 *
 * - One consumer per id at a time. Checking the done marker and taking the
 *   lease are one Coordinator call (beginJob), so two copies cannot both
 *   start. A copy that arrives while the lease is held is sent again later.
 * - A job that succeeded never runs again. The done marker is kept for a week,
 *   so a webhook Meta delivers twice, or a redelivered message, is dropped.
 * - Failed jobs are tried again with the same backoff as before: three tries
 *   for DM jobs, 5, 15 and 45 minutes apart. The retry is a new message with
 *   the next attempt number, and the failure is recorded after the last try.
 * - A job that keeps getting killed (CPU limit, subrequest limit, deploy)
 *   never reaches its catch block, so its attempts never count. beginJob
 *   counts unfinished starts instead, and after MAX_UNFINISHED_STARTS the job
 *   is recorded as failed and dropped rather than rerun forever.
 *
 * Retries are new messages rather than message.retry(), so the attempt count
 * belongs to the job and not to Cloudflare's delivery count, which also rises
 * on redeliveries the job never saw.
 */

import { coordinator } from "@/lib/cloudflare/coordinator";
import { ContinueLater } from "@/lib/cloudflare/budget";
import { enqueueDm, enqueueScheduled } from "./client";
import { processDmJob, recordDmJobFailure } from "./dm-worker";
import { runScheduledJob, recordScheduledJobFailure } from "@/lib/jobs/run";
import { recordJobHeartbeat } from "@/lib/ops/worker-health";
import { prisma } from "@/lib/db/client";
import type { DmQueueJob, QueueEnvelope, QueueName, ScheduledJob } from "./types";

const MINUTE_MS = 60_000;
// Longer than any job can run: the Worker stops a queue invocation at 15 minutes.
export const LEASE_MS = 16 * MINUTE_MS;
const DONE_TTL_MS = 7 * 24 * 60 * MINUTE_MS;
// When another consumer holds the id, look again after this long.
const BUSY_RETRY_MS = 5 * MINUTE_MS;
// Runs that may start and never finish before the job is given up on.
export const MAX_UNFINISHED_STARTS = 4;
// Continuations one job may chain. Each continuation must make progress, so
// this is far above any real job; it only stops a job that has stopped
// progressing from looping and spending the day's queue operations.
export const MAX_CONTINUATIONS = 40;

export const DM_BACKOFF_MS = [5 * MINUTE_MS, 15 * MINUTE_MS, 45 * MINUTE_MS];
export const DM_MAX_ATTEMPTS = 3;
// Scheduled jobs run again at the next tick, so one try is enough.
const SCHEDULED_MAX_ATTEMPTS = 1;

export type RunResult =
  | "done"
  | "duplicate"
  | "busy"
  | "continued"
  | "retry_scheduled"
  | "failed";

type Envelope = QueueEnvelope<DmQueueJob> | QueueEnvelope<ScheduledJob>;

async function resend(
  queue: QueueName,
  envelope: Envelope,
  attempt: number,
  delayMs: number,
  cursor?: string,
  continuations?: number
): Promise<void> {
  const options = {
    id: envelope.id,
    attempt,
    delayMs,
    cursor,
    ...(continuations ? { continuations } : {}),
  };
  if (queue === "dm") {
    await enqueueDm(envelope.job as DmQueueJob, options);
  } else {
    await enqueueScheduled(envelope.job as ScheduledJob, options);
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Records a message that Cloudflare gave up on after its redeliveries
 * (wrangler.jsonc max_retries), so the loss shows on the diagnostics page with
 * enough to replay it by hand. Only ids and names are kept.
 */
export async function recordDeadLetter(envelope: Envelope): Promise<void> {
  const job = envelope.job as DmQueueJob | ScheduledJob;
  const data = "data" in job ? (job.data as Record<string, unknown>) : {};
  await prisma.operationalEvent.create({
    data: {
      source: "WORKER",
      level: "ERROR",
      message: `Queue message ${envelope.id} was dropped after about 15 hours of failed deliveries`,
      payload: {
        jobId: envelope.id,
        job: job.name,
        attempt: envelope.attempt,
        instagramAccountId: typeof data.instagramAccountId === "string" ? data.instagramAccountId : null,
        commentId: typeof data.commentId === "string" ? data.commentId : null,
        automationId: typeof data.automationId === "string" ? data.automationId : null,
      },
    },
  });
}

export async function runQueueMessage(
  queue: QueueName,
  envelope: Envelope
): Promise<RunResult> {
  const jobs = coordinator(`jobs:${queue}`);
  const owner = crypto.randomUUID();

  const begun = await jobs.beginJob(
    envelope.id,
    owner,
    LEASE_MS,
    MAX_UNFINISHED_STARTS,
    DONE_TTL_MS,
    envelope.attempt
  );
  if (begun === "duplicate") return "duplicate";
  if (begun === "busy") {
    await resend(
      queue,
      envelope,
      envelope.attempt,
      BUSY_RETRY_MS,
      envelope.cursor,
      envelope.continuations
    );
    return "busy";
  }
  if (begun === "exhausted") {
    const error = new Error(
      `stopped after ${MAX_UNFINISHED_STARTS} runs that never finished (each was killed, for example by a Worker limit)`
    );
    await recordFailure(queue, envelope, error);
    await jobs.finishJob(envelope.id, owner, DONE_TTL_MS);
    return "failed";
  }

  let result: RunResult;
  try {
    if (queue === "dm") {
      await processDmJob(envelope.id, envelope.job as DmQueueJob, envelope.attempt - 1);
    } else {
      await runScheduledJob(envelope.id, envelope.job as ScheduledJob, envelope.cursor);
    }
    result = "done";
  } catch (thrown) {
    const error = asError(thrown);
    if (error instanceof ContinueLater) {
      const continuations = (envelope.continuations ?? 0) + 1;
      if (continuations > MAX_CONTINUATIONS) {
        await recordFailure(
          queue,
          envelope,
          new Error(`stopped after ${MAX_CONTINUATIONS} continuations without finishing`)
        );
        await jobs.finishJob(envelope.id, owner, DONE_TTL_MS);
        return "failed";
      }
      // Finish this run first, or the continuation, which may start at once on
      // another consumer, would find the lease held and wait five minutes.
      await jobs.finishJob(envelope.id, owner, null);
      await resend(queue, envelope, envelope.attempt, 0, error.cursor, continuations);
      return "continued";
    }
    const maxAttempts = queue === "dm" ? DM_MAX_ATTEMPTS : SCHEDULED_MAX_ATTEMPTS;
    console.error(
      `[Queue ${queue}] Job ${envelope.id} failed (attempt ${envelope.attempt} of ${maxAttempts}):`,
      error.message
    );
    if (envelope.attempt < maxAttempts) {
      // The retry is sent first. Only then is the next attempt recorded,
      // which turns a stray older copy into a duplicate; if the send fails,
      // the redelivered copy of this attempt must still be able to run.
      const delayMs = DM_BACKOFF_MS[Math.min(envelope.attempt - 1, DM_BACKOFF_MS.length - 1)];
      try {
        await resend(queue, envelope, envelope.attempt + 1, delayMs);
      } catch (sendError) {
        // Free the lease so Cloudflare's redelivery of this message can run.
        await jobs.finishJob(envelope.id, owner, null).catch(() => {});
        throw sendError;
      }
      await jobs.finishJob(envelope.id, owner, null, envelope.attempt + 1);
      result = "retry_scheduled";
    } else {
      await recordFailure(queue, envelope, error);
      // Done, so no stray copy starts the retries over.
      await jobs.finishJob(envelope.id, owner, DONE_TTL_MS);
      result = "failed";
    }
    await recordJobHeartbeat(queue).catch(() => {});
    return result;
  }

  // The job succeeded, so failing to record that is not a job failure. Without
  // the marker a redelivered copy runs again, and the job's own checks (DmLog
  // status, the send markers) keep that from sending twice.
  await jobs.finishJob(envelope.id, owner, DONE_TTL_MS).catch((error) => {
    console.error(`[Queue ${queue}] Could not mark ${envelope.id} done:`, error);
  });
  await recordJobHeartbeat(queue).catch(() => {});
  return result;
}

async function recordFailure(queue: QueueName, envelope: Envelope, error: Error): Promise<void> {
  if (queue === "dm") {
    await recordDmJobFailure(envelope.id, envelope.job as DmQueueJob, envelope.attempt, error);
  } else {
    await recordScheduledJobFailure(envelope.id, envelope.job as ScheduledJob, error);
  }
}
