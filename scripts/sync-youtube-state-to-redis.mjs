#!/usr/bin/env node
/**
 * Rollback helper: copies the YouTube poller's state from D1 back into the
 * Mac's Redis, so a Mac restarted after the cutover does not sweep comments
 * that Cloudflare already answered.
 *
 *   node scripts/sync-youtube-state-to-redis.mjs            # prints what it would set
 *   node scripts/sync-youtube-state-to-redis.mjs --execute  # sets the keys
 *
 * It writes the keys the Mac's poller reads: yt:cursor:<automationId> (ISO
 * time), yt:lastpoll:<id> and yt:lastvisit:<id> (milliseconds), each kept 30
 * days, as the poller kept them.
 */

import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const EXECUTE = args.includes("--execute");
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const D1_DATABASE = option("database", "openreply");
const REDIS_CONTAINER = option("redis", "openreply-prod-redis-1");
const TTL_SECONDS = String(30 * 24 * 60 * 60);

function run(command, commandArgs) {
  return execFileSync(command, commandArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

const out = run("npx", [
  "wrangler",
  "d1",
  "execute",
  D1_DATABASE,
  "--remote",
  "--json",
  "--command",
  'SELECT "automationId", "cursorAt", "lastPollAt", "lastVisitAt" FROM "YouTubePollState"',
]);
const rows = JSON.parse(out)[0].results;

let keys = 0;
for (const row of rows) {
  const sets = [];
  if (row.cursorAt) sets.push([`yt:cursor:${row.automationId}`, new Date(row.cursorAt).toISOString()]);
  if (row.lastPollAt) sets.push([`yt:lastpoll:${row.automationId}`, String(Date.parse(row.lastPollAt))]);
  if (row.lastVisitAt) sets.push([`yt:lastvisit:${row.automationId}`, String(Date.parse(row.lastVisitAt))]);
  for (const [key, value] of sets) {
    keys += 1;
    if (EXECUTE) {
      run("docker", ["exec", REDIS_CONTAINER, "redis-cli", "SET", key, value, "EX", TTL_SECONDS]);
    }
  }
}
console.log(
  `${rows.length} campaigns, ${keys} keys${EXECUTE ? " set in Redis" : ". Dry run: pass --execute to set them"}.`
);
