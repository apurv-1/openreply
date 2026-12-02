/**
 * Rate limiter for Instagram private replies.
 *
 * The cap matches Meta's documented limit for this exact call: 750 private
 * replies per hour per Instagram professional account, for comments on posts
 * and reels. Exceeding it risks 429s and app-level restrictions, so the worker
 * requeues rather than pushing through.
 * https://developers.facebook.com/docs/graph-api/overview/rate-limiting/
 *
 * Note this is a hard ceiling with no headroom. If Meta throttles before the
 * documented limit, or other calls on the same account share the bucket, lower
 * this value.
 *
 * The counter is a fixed one-hour window in the account's own Coordinator
 * Durable Object (cloudflare/coordinator.ts), so concurrent jobs for one
 * account reserve slots one at a time, as the Redis Lua script did.
 */

import { coordinator } from "@/lib/cloudflare/coordinator";

const RATE_LIMIT_MAX = 750; // private replies per hour, per Meta's documented cap
const RATE_LIMIT_WINDOW = 3600; // 1 hour in seconds
const REQUEUE_DELAY_MS = 30 * 60 * 1000; // 30 minutes
const MAX_REQUEUE_ATTEMPTS = 3;

export interface RateLimitResult {
  allowed: boolean;
  currentCount: number;
  remainingDMs: number;
  shouldRequeue: boolean;
  requeueDelayMs: number;
  shouldSkip: boolean;
  reserved: boolean;
}

function scope(instagramAccountId: string): string {
  return `rate:dm:${instagramAccountId}`;
}

const KEY = "private-replies";

function blockedResult(count: number, requeueAttempt: number): RateLimitResult {
  const skip = requeueAttempt >= MAX_REQUEUE_ATTEMPTS;
  return {
    allowed: false,
    currentCount: count,
    remainingDMs: 0,
    shouldRequeue: !skip,
    requeueDelayMs: skip ? 0 : REQUEUE_DELAY_MS,
    shouldSkip: skip,
    reserved: false,
  };
}

/**
 * Atomically reserves a DM send slot for an Instagram account. Concurrent jobs
 * cannot all pass the check before any of them counts.
 */
export async function reserveDMSlot(
  instagramAccountId: string,
  requeueAttempt: number = 0
): Promise<RateLimitResult> {
  const result = await coordinator(scope(instagramAccountId)).reserve(
    KEY,
    1,
    RATE_LIMIT_MAX,
    RATE_LIMIT_WINDOW * 1000
  );
  if (!result.reserved) return blockedResult(result.total, requeueAttempt);
  return {
    allowed: true,
    currentCount: result.total,
    remainingDMs: RATE_LIMIT_MAX - result.total,
    shouldRequeue: false,
    requeueDelayMs: 0,
    shouldSkip: false,
    reserved: true,
  };
}

/** The current hour's DM count for an Instagram account. */
export async function getCurrentDMCount(instagramAccountId: string): Promise<number> {
  return coordinator(scope(instagramAccountId)).count(KEY);
}

export { RATE_LIMIT_MAX, RATE_LIMIT_WINDOW, REQUEUE_DELAY_MS, MAX_REQUEUE_ATTEMPTS };
