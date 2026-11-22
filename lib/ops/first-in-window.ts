/**
 * Lets a caller act once per fixed time window, for example to write one
 * OperationalEvent per window instead of one per request.
 */

import { getRedisConnection } from "@/lib/queue/client";

// The shared connection retries forever while Redis is down (BullMQ needs that),
// so a command could wait indefinitely. Give up after this long instead.
const REDIS_TIMEOUT_MS = 2_000;

/**
 * Returns true for the first call per key in each window, and false for every
 * later call in that window. Uses Redis INCR plus EXPIRE, with a TTL of twice
 * the window. Returns false when Redis fails or is slow, so a Redis outage
 * leans toward not acting.
 */
export async function firstInWindow(
  key: string,
  windowSeconds: number
): Promise<boolean> {
  const bucket = Math.floor(Date.now() / 1000 / windowSeconds);
  const redisKey = `${key}:${bucket}`;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Redis timed out")),
      REDIS_TIMEOUT_MS
    );
  });

  try {
    const redis = getRedisConnection();
    const count = await Promise.race([redis.incr(redisKey), timeout]);
    if (count !== 1) return false;
    // The key names its own window, so a failed EXPIRE only leaves one stale key behind.
    await Promise.race([redis.expire(redisKey, windowSeconds * 2), timeout]).catch(
      () => {}
    );
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
