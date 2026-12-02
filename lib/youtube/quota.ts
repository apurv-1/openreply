/**
 * The daily YouTube Data API budget openreply allows itself.
 *
 * Google gives a project 10,000 units a day and resets the count at midnight
 * Pacific time. openreply shares its Google project with the reel publisher,
 * and one upload costs about 1,750 units, so the default cap of 8,000 leaves
 * room for one post a day.
 *
 * The counter lives in the "yt-quota" Coordinator Durable Object
 * (cloudflare/coordinator.ts), which makes each reservation atomic. Losing it
 * only restarts the count, and Google's own quotaExceeded answer is still
 * handled.
 */

import { coordinator } from "@/lib/cloudflare/coordinator";

const SCOPE = "yt-quota";

const DEFAULT_CAP = 8000;
const KEY_TTL_MS = 48 * 60 * 60 * 1000;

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

/** Atomically reserves `units` for today. False when that would pass the cap. */
export async function reserveUnits(
  units: number,
  now: Date = new Date()
): Promise<boolean> {
  const result = await coordinator(SCOPE).reserve(
    `used:${quotaDay(now)}`,
    units,
    dailyQuotaCap(),
    KEY_TTL_MS
  );
  return result.reserved;
}

/** Marks today as spent, after Google answered quotaExceeded. */
export async function exhaustDay(now: Date = new Date()): Promise<void> {
  await coordinator(SCOPE).put(
    `used:${quotaDay(now)}`,
    String(dailyQuotaCap()),
    KEY_TTL_MS
  );
}

/** True only the first time it is called each day, so the cap is logged once. */
export async function firstCapOfDay(now: Date = new Date()): Promise<boolean> {
  return coordinator(SCOPE).putIfAbsent(`capped:${quotaDay(now)}`, "1", KEY_TTL_MS);
}
