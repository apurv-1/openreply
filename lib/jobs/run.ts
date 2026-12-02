/**
 * Runs the scheduled jobs that arrive on the openreply-jobs queue. The cron
 * tick (cloudflare/schedule.ts) decides which are due and queues them; the job
 * runner (lib/queue/runner.ts) calls runScheduledJob for each.
 */

import { prisma } from "@/lib/db/client";
import { cloudflareEnv } from "@/lib/cloudflare/env";
import type { ScheduledJob } from "@/lib/queue/types";
import { outboundEnabled } from "@/lib/cloudflare/outbound";
import { dueYouTubeCampaigns, sweepYouTubeCampaign } from "@/lib/youtube/poller";
import { attachNextReel } from "./attach-next-reel";
import { refreshTokens } from "./refresh-tokens";
import { snapshotFollowers } from "./snapshot-followers";

/**
 * Queues one youtube-campaign job per due campaign, all sharing this sweep's
 * id for the reply cap. The job ids repeat within a sweep, so a planning job
 * that runs twice does not sweep a campaign twice.
 */
async function planYouTubeSweep(sweepId: string): Promise<{ due: number }> {
  const sweptAt = new Date();
  const due = await dueYouTubeCampaigns(sweptAt);
  for (let start = 0; start < due.length; start += 100) {
    await cloudflareEnv().JOBS_QUEUE.sendBatch(
      due.slice(start, start + 100).map((automationId) => ({
        body: {
          id: `youtube-campaign:${sweepId}:${automationId}`,
          attempt: 1,
          job: {
            name: "youtube-campaign",
            data: { automationId, sweepId, sweptAt: sweptAt.toISOString() },
          },
        },
      }))
    );
  }
  return { due: due.length };
}

/** `cursor` is set on a continuation: the last item the previous run finished. */
export async function runScheduledJob(
  id: string,
  job: ScheduledJob,
  cursor?: string
): Promise<void> {
  // Before the cutover a YouTube sweep would record dry-run replies as sent
  // and move cursors past real comments in the copied data. The cron tick
  // already leaves the sweep out (cloudflare/schedule.ts); this also covers
  // jobs queued before OUTBOUND_ENABLED changed.
  if ((job.name === "youtube-sweep" || job.name === "youtube-campaign") && !outboundEnabled()) {
    console.log(`[Jobs] ${id}: skipped, outbound writes are off`);
    return;
  }

  let summary: unknown;
  switch (job.name) {
    case "attach-next-reel":
      summary = await attachNextReel(cursor);
      break;
    case "refresh-tokens":
      summary = await refreshTokens(cursor);
      break;
    case "snapshot-followers":
      summary = await snapshotFollowers(cursor);
      break;
    case "youtube-sweep":
      // The sweep's id is the planning job's id, which names the tick.
      summary = await planYouTubeSweep(id);
      break;
    case "youtube-campaign":
      summary = await sweepYouTubeCampaign(
        job.data.automationId,
        job.data.sweepId,
        new Date(job.data.sweptAt)
      );
      break;
    default: {
      const unknown: never = job;
      throw new Error(`Unknown scheduled job ${JSON.stringify(unknown)}`);
    }
  }
  console.log(`[Jobs] ${id}:`, JSON.stringify(summary));
}

export async function recordScheduledJobFailure(
  id: string,
  job: ScheduledJob,
  error: Error
): Promise<void> {
  await prisma.operationalEvent
    .create({
      data: {
        source: "WORKER",
        level: "ERROR",
        message: `Scheduled job ${id} failed: ${error.message}`,
        payload: { jobId: id, job: job.name },
      },
    })
    .catch((recordError) => {
      console.error("[Jobs] Failed to record job failure:", recordError);
    });
}
