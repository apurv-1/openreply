/**
 * Which jobs each cron tick starts.
 *
 * Cloudflare's free plan allows five cron triggers per account, so openreply
 * uses one, every 15 minutes, and this table decides what is due at each tick.
 * The tick only queues jobs; each job then runs in its own invocation with its
 * own subrequest budget and retries (lib/queue/runner.ts).
 *
 * The decision uses the tick's scheduled time, not the clock, so a tick that
 * starts late still runs the jobs of its slot. Job ids name the slot, so a
 * tick that is delivered twice queues jobs the runner drops as duplicates.
 * All times are UTC.
 */

import type { ScheduledJob } from "../lib/queue/types";

export interface DueJob {
  id: string;
  job: ScheduledJob;
}

const TICK_MINUTES = 15;

/**
 * `outboundEnabled` is false before the cutover. The YouTube sweep is then
 * left out: its dry-run replies would be recorded as sent and move each
 * campaign's cursor past real comments in the copied data, and the copy taken
 * at the cutover must start exactly where the Mac stopped.
 */
export function dueJobs(
  scheduledTime: Date,
  options: { outboundEnabled: boolean }
): DueJob[] {
  const slot = new Date(scheduledTime);
  slot.setUTCSeconds(0, 0);
  slot.setUTCMinutes(slot.getUTCMinutes() - (slot.getUTCMinutes() % TICK_MINUTES));
  const key = slot.toISOString();
  const firstTickOfHour = slot.getUTCMinutes() === 0;
  const hour = slot.getUTCHours();

  const due: DueJob[] = [
    // A "next reel" campaign goes live within one tick of the reel.
    { id: `attach-next-reel:${key}`, job: { name: "attach-next-reel" } },
  ];
  if (firstTickOfHour) {
    // YouTube has no comment webhooks; each campaign has its own cadence
    // inside the sweep (lib/youtube/poller.ts pollEveryMs).
    if (options.outboundEnabled) {
      due.push({ id: `youtube-sweep:${key}`, job: { name: "youtube-sweep" } });
    }
    if (hour === 5) {
      due.push({ id: `refresh-tokens:${key}`, job: { name: "refresh-tokens" } });
    }
    if (hour === 7) {
      due.push({ id: `snapshot-followers:${key}`, job: { name: "snapshot-followers" } });
    }
  }
  return due;
}
