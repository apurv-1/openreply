/**
 * The outbound switch.
 *
 * openreply runs on Cloudflare next to the Mac stack until the cutover, with a
 * copy of the same database and the same Instagram and Google tokens. If it
 * could post, it would reply and DM twice. So every write to Instagram,
 * Facebook, YouTube or the reply writer is refused unless OUTBOUND_ENABLED is
 * exactly "true".
 *
 * The guard itself is in cloudflare/worker.ts, around the Worker's fetch: it
 * covers every code path without each client having to remember it. With the
 * switch off, a write to Meta or YouTube gets a fake success and is logged as
 * "[dry run]", so the queues and logs can be tested end to end; a write to any
 * other service that is not on the allow list fails.
 */

export function outboundEnabled(): boolean {
  return process.env.OUTBOUND_ENABLED === "true";
}
