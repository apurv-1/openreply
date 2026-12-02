/**
 * Lets a caller act once per fixed time window, for example to write one
 * OperationalEvent per window instead of one per request.
 */

import { coordinator } from "@/lib/cloudflare/coordinator";
import { OPS_SCOPE } from "./worker-health";

/**
 * Returns true for the first call per key in each window, and false for every
 * later call in that window. Returns false when the Coordinator fails, so an
 * outage leans toward not acting.
 */
export async function firstInWindow(
  key: string,
  windowSeconds: number
): Promise<boolean> {
  const bucket = Math.floor(Date.now() / 1000 / windowSeconds);
  try {
    return await coordinator(OPS_SCOPE).putIfAbsent(
      `${key}:${bucket}`,
      "1",
      windowSeconds * 2 * 1000
    );
  } catch {
    return false;
  }
}
