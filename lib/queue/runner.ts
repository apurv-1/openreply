/**
 * Runs one queue message. cloudflare/worker.ts posts every message from both
 * queues to /api/internal/jobs, which calls runQueueMessage.
 *
 * Cloudflare Queues deliver at least once and know nothing of job ids, so this
 * gives each message the guarantees BullMQ gave on the Mac:
 *
 * - One consumer per id at a time. The runner holds a lease on the id in the
 *   Coordinator while the job runs. A second copy that arrives meanwhile is
 *   sent again later instead of running alongside.
 * - A job that succeeded never runs again. A done marker is kept for a week, so
 *   a webhook Meta delivers twice, or a message the queue redelivers, is
 *   dropped.
 * - Failed jobs are tried again with the same backoff as before: three tries
 *   for DM jobs, 5, 15 and 45 minutes apart. The retry is a new message with
 *   the next attempt number, and the failure is recorded after the last try.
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
import type { DmQueueJob, QueueEnvelope, QueueName, ScheduledJob } from "./types";

const MINUTE_MS = 60_000;
// Longer than any job can run: the Worker stops a queue invocation at 15 minutes.
export const LEASE_MS = 16 * MINUTE_MS;
const DONE_TTL_MS = 7 * 24 * 60 * MINUTE_MS;
// When another consumer holds the id, look again after this long.
const BUSY_RETRY_MS = 5 * MINUTE_MS;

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
  delayMs: number
): Promise<void> {
  const options = { id: envelope.id, attempt, delayMs };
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
 * Runs the message and returns what happened. Throws only when it could not
 * record the outcome (for example the Coordinator is unreachable); the worker
 * then lets Cloudflare deliver the message again.
 */
export async function runQueueMessage(
  queue: QueueName,
  envelope: Envelope
): Promise<RunResult> {
  const jobs = coordinator(`jobs:${queue}`);
  const doneKey = `done:${envelope.id}`;
  const leaseKey = `lease:${envelope.id}`;

  if ((await jobs.get(doneKey)) !== null) return "duplicate";

  const owner = crypto.randomUUID();
  if (!(await jobs.acquire(leaseKey, owner, LEASE_MS))) {
    await resend(queue, envelope, envelope.attempt, BUSY_RETRY_MS);
    return "busy";
  }

  // Stays "failed" if recording the outcome throws below.
  let result: RunResult = "failed";
  try {
    if (queue === "dm") {
      await processDmJob(
        envelope.id,
        envelope.job as DmQueueJob,
        envelope.attempt - 1
      );
    } else {
      await runScheduledJob(envelope.id, envelope.job as ScheduledJob);
    }
    result = "done";
  } catch (thrown) {
    const error = asError(thrown);
    if (error instanceof ContinueLater) {
      await resend(queue, envelope, envelope.attempt, 0);
      result = "continued";
    } else {
      const maxAttempts = queue === "dm" ? DM_MAX_ATTEMPTS : SCHEDULED_MAX_ATTEMPTS;
      console.error(
        `[Queue ${queue}] Job ${envelope.id} failed (attempt ${envelope.attempt} of ${maxAttempts}):`,
        error.message
      );
      if (envelope.attempt < maxAttempts) {
        const delayMs =
          DM_BACKOFF_MS[Math.min(envelope.attempt - 1, DM_BACKOFF_MS.length - 1)];
        await resend(queue, envelope, envelope.attempt + 1, delayMs);
        result = "retry_scheduled";
      } else {
        if (queue === "dm") {
          await recordDmJobFailure(
            envelope.id,
            envelope.job as DmQueueJob,
            envelope.attempt,
            error
          );
        } else {
          await recordScheduledJobFailure(
            envelope.id,
            envelope.job as ScheduledJob,
            error
          );
        }
        result = "failed";
      }
    }
  } finally {
    if (result === "done") {
      // The job succeeded, so a failure to record that is not a job failure.
      // Without the marker a redelivered copy runs again, and the job's own
      // checks (DmLog status, the reply logs) keep that from sending twice.
      await jobs.put(doneKey, "1", DONE_TTL_MS).catch((error) => {
        console.error(`[Queue ${queue}] Could not mark ${envelope.id} done:`, error);
      });
    }
    await jobs.release(leaseKey, owner).catch(() => {});
  }

  await recordJobHeartbeat(queue).catch(() => {});
  return result;
}
