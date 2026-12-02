/**
 * The jobs that travel on the two Cloudflare Queues.
 *
 * openreply-dm carries Instagram comment and button-tap jobs from the webhook.
 * openreply-jobs carries the scheduled work the cron tick starts
 * (cloudflare/schedule.ts) and the per-campaign YouTube sweeps.
 */

export type CommentSource = "WEBHOOK" | "POLLING";

export interface ProcessCommentJob {
  instagramAccountId: string;
  commentId: string;
  commentText: string;
  commenterId: string;
  commenterName?: string;
  mediaId: string;
  /** Set when the comment is a reply inside another comment's thread. */
  parentId?: string;
  requeueAttempt?: number;
  source?: CommentSource;
}

// Delivered when a user taps an opening DM's button; carries the reveal target.
export interface ProcessPostbackJob {
  instagramAccountId: string;
  userId: string;
  payload: string;
  mid?: string;
  fallback?: boolean;
}

export type DmQueueJob =
  | { name: "process-comment"; data: ProcessCommentJob }
  | { name: "process-postback"; data: ProcessPostbackJob };

export type ScheduledJob =
  | { name: "attach-next-reel" }
  | { name: "refresh-tokens" }
  | { name: "snapshot-followers" }
  | { name: "youtube-sweep" }
  | {
      name: "youtube-campaign";
      /** sweptAt is when the sweep was planned, as an ISO string. */
      data: { automationId: string; sweepId: string; sweptAt: string };
    };

/**
 * What a queue message holds. `id` plays the part of BullMQ's job id: one id
 * is processed by one consumer at a time and, once it succeeds, never again
 * (lib/queue/runner.ts). `attempt` counts failed tries, starting at 1.
 */
export interface QueueEnvelope<Job> {
  id: string;
  attempt: number;
  job: Job;
  /**
   * Where a job that stopped early to stay inside its subrequest budget left
   * off (ContinueLater), so the continuation does not start over.
   */
  cursor?: string;
  /** How many times this job has continued so far (ContinueLater). */
  continuations?: number;
}

export type QueueName = "dm" | "jobs";
