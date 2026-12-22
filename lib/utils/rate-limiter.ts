/**
 * Paces the first DM to each Instagram commenter (Meta calls it a private reply).
 *
 * Meta documents 750 of these per hour per professional account, but it can
 * refuse far sooner: on 22 Dec 2026 it began answering with error 613 after
 * about 127 in an hour. So sends are spread evenly at a much lower rate, and a
 * refusal pauses every first DM on the account. A DM that cannot go yet is given a
 * time, and the worker moves its job to that time.
 *
 * DMs to people who tapped a button are a different call and are not paced here.
 * https://developers.facebook.com/documentation/instagram-platform/overview
 */

import Redis from "ioredis";

export const DMS_PER_HOUR = 100;
export const DM_INTERVAL_MS = (60 * 60 * 1000) / DMS_PER_HOUR;
export const FIRST_PAUSE_MS = 30 * 60 * 1000;
export const MAX_PAUSE_MS = 4 * 60 * 60 * 1000;
// How long the number of pauses in a row is remembered without a new one.
const PAUSE_MEMORY_MS = 24 * 60 * 60 * 1000;

let redis: Redis | null = null;

function getRedis(): Redis {
  if (!redis) {
    redis = new Redis(process.env.REDIS_URL!, {
      maxRetriesPerRequest: null, // required by BullMQ
    });
  }
  return redis;
}

const nextKey = (accountId: string) => `rate:dm:next:${accountId}`;
const lastKey = (accountId: string) => `rate:dm:last:${accountId}`;
const pauseKey = (accountId: string) => `rate:dm:pause:${accountId}`;
const pauseCountKey = (accountId: string) => `rate:dm:pauses:${accountId}`;

// KEYS: next, pause, last. ARGV: now, interval, turn ("" to take a new one).
// Turns only spread out the waiting. What limits the rate is the gap since the
// last DM, so jobs that wake late still go one at a time and none is sent to
// the back of the line. Returns 0 when the DM may go now, which claims the send,
// or the time to wait for.
const RESERVE_SCRIPT = `
local now = tonumber(ARGV[1])
local interval = tonumber(ARGV[2])
local turn = tonumber(ARGV[3])
local paused_until = tonumber(redis.call("GET", KEYS[2]) or "0")
if not turn then
  turn = math.max(now, tonumber(redis.call("GET", KEYS[1]) or "0"), paused_until)
  local next_turn = turn + interval
  redis.call("SET", KEYS[1], string.format("%.0f", next_turn), "PX", string.format("%.0f", next_turn - now))
end
local last = tonumber(redis.call("GET", KEYS[3]) or "0")
local ready = math.max(turn, paused_until, last + interval)
if ready <= now then
  redis.call("SET", KEYS[3], string.format("%.0f", now), "PX", ARGV[2])
  return 0
end
return ready
`;

// KEYS: pause, pause count. ARGV: now, first pause, longest pause, memory.
// Several sends can be refused at once; only the first starts a pause.
const PAUSE_SCRIPT = `
local now = tonumber(ARGV[1])
local paused_until = tonumber(redis.call("GET", KEYS[1]) or "0")
if paused_until > now then
  return paused_until
end
local count = redis.call("INCR", KEYS[2])
redis.call("PEXPIRE", KEYS[2], ARGV[4])
local length = math.min(tonumber(ARGV[2]) * 2 ^ (count - 1), tonumber(ARGV[3]))
local resume = now + length
redis.call("SET", KEYS[1], string.format("%.0f", resume), "PX", string.format("%.0f", length))
return resume
`;

/**
 * Returns null when this DM may be sent now, and claims the send. Otherwise
 * returns when (epoch ms) to ask again, with that time as `turn`.
 */
export async function reserveDMSlot(
  accountId: string,
  turn?: number
): Promise<number | null> {
  const waitUntil = Number(
    await getRedis().eval(
      RESERVE_SCRIPT,
      3,
      nextKey(accountId),
      pauseKey(accountId),
      lastKey(accountId),
      Date.now(),
      DM_INTERVAL_MS,
      turn ?? ""
    )
  );
  return waitUntil === 0 ? null : waitUntil;
}

/**
 * Stops first DMs on this account after Instagram refused one for its rate
 * limit. The pause is 30 minutes and doubles, up to 4 hours, while Instagram
 * keeps refusing. Returns when sending resumes (epoch ms).
 */
export async function pauseDMs(accountId: string): Promise<number> {
  return Number(
    await getRedis().eval(
      PAUSE_SCRIPT,
      2,
      pauseKey(accountId),
      pauseCountKey(accountId),
      Date.now(),
      FIRST_PAUSE_MS,
      MAX_PAUSE_MS,
      PAUSE_MEMORY_MS
    )
  );
}

/** Instagram accepted a first DM, so the next pause starts at 30 minutes again. */
export async function recordDMAccepted(accountId: string): Promise<void> {
  const client = getRedis();
  // A send already under way when a pause began says nothing about the limit now.
  if (await client.exists(pauseKey(accountId))) return;
  await client.del(pauseCountKey(accountId));
}
