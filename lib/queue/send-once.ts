/**
 * At most once for sends that Instagram does not deduplicate.
 *
 * Instagram accepts one private reply per comment, so a comment's DM cannot go
 * out twice. Public comment replies and direct messages after a button tap
 * have no such guard. If a Worker is killed after such a send and before its
 * log row is written (a CPU or subrequest limit, a deploy), the retry would
 * send again. So a marker is written in the Coordinator before the send:
 *
 * - no marker: the send goes ahead;
 * - a marker from an earlier run: that run's outcome is unknown, so this one
 *   does not send, and the caller records that;
 * - the send fails with an answer from Instagram (MetaApiError): nothing went
 *   out, so the marker is removed and a retry may send.
 *
 * A network error or timeout leaves the marker: the message may have gone out,
 * and a missing reply is better than a duplicate one.
 */

import { coordinator } from "@/lib/cloudflare/coordinator";
import { MetaApiError } from "@/lib/meta/client";

const MARKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type SendOnceResult<T> = { sent: true; value: T } | { sent: false };

export async function sendOnce<T>(
  scope: string,
  key: string,
  send: () => Promise<T>
): Promise<SendOnceResult<T>> {
  const markers = coordinator(`sends:${scope}`);
  if (!(await markers.putIfAbsent(key, new Date().toISOString(), MARKER_TTL_MS))) {
    return { sent: false };
  }
  try {
    return { sent: true, value: await send() };
  } catch (error) {
    if (error instanceof MetaApiError) {
      await markers.delete(key).catch(() => {});
    }
    throw error;
  }
}

export const UNKNOWN_OUTCOME =
  "An earlier attempt's outcome is unknown, so this was not sent again";

/**
 * Records that a send to this key is happening, whether or not one happened
 * before. For sends that may repeat on purpose (a reveal on every button
 * tap), but that a fallback must not repeat.
 */
export async function markSending(scope: string, key: string): Promise<void> {
  await coordinator(`sends:${scope}`).put(key, new Date().toISOString(), MARKER_TTL_MS);
}

/** Whether markSending or sendOnce has recorded this key. */
export async function hasMarker(scope: string, key: string): Promise<boolean> {
  return (await coordinator(`sends:${scope}`).get(key)) !== null;
}
