/**
 * The daily YouTube Data API budget openreply allows itself.
 *
 * Google gives a project 10,000 units a day and resets the count at midnight
 * Pacific time. openreply shares its Google project with the reel publisher,
 * and one upload costs about 1,750 units, so the default cap of 8,000 leaves
 * room for one post a day.
 *
 * The counter lives in Redis because it must be atomic and Redis already
 * holds Meta's rate limit (lib/utils/rate-limiter.ts). Losing it only restarts
 * the count, and Google's own quotaExceeded answer is still handled.
 */

import { getRedisConnection } from "@/lib/queue/client";

const DEFAULT_CAP = 8000;
const KEY_TTL_SECONDS = 48 * 60 * 60;

export function dailyQuotaCap(): number {
  const value = Number(process.env.YOUTUBE_DAILY_QUOTA_CAP);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_CAP;
}

const dayFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The quota day in Google's time zone, as YYYY-MM-DD. */
export function quotaDay(now: Date): string {
  return dayFormat.format(now);
}

// Adds ARGV[1] units unless that would pass the cap in ARGV[2]. Returns 1 when
// the units were reserved and 0 when they were not.
const RESERVE_UNITS_SCRIPT = `
local used = tonumber(redis.call("GET", KEYS[1]) or "0")
local units = tonumber(ARGV[1])
local cap = tonumber(ARGV[2])
if used + units > cap then
  return 0
end
redis.call("INCRBY", KEYS[1], units)
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[3]))
return 1
`;

/** Atomically reserves `units` for today. False when that would pass the cap. */
export async function reserveUnits(
  units: number,
  now: Date = new Date()
): Promise<boolean> {
  const result = await getRedisConnection().eval(
    RESERVE_UNITS_SCRIPT,
    1,
    `yt:quota:${quotaDay(now)}`,
    units,
    dailyQuotaCap(),
    KEY_TTL_SECONDS
  );
  return Number(result) === 1;
}

/** Marks today as spent, after Google answered quotaExceeded. */
export async function exhaustDay(now: Date = new Date()): Promise<void> {
  await getRedisConnection().set(
    `yt:quota:${quotaDay(now)}`,
    dailyQuotaCap(),
    "EX",
    KEY_TTL_SECONDS
  );
}

/** True only the first time it is called each day, so the cap is logged once. */
export async function firstCapOfDay(now: Date = new Date()): Promise<boolean> {
  const result = await getRedisConnection().set(
    `yt:quota:capped:${quotaDay(now)}`,
    "1",
    "EX",
    KEY_TTL_SECONDS,
    "NX"
  );
  return result === "OK";
}
