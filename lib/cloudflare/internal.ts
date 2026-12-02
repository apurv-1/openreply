/**
 * Marks requests that come from inside the Worker itself: queue messages
 * (cloudflare/worker.ts posts each one to /api/internal/jobs) and calls from
 * the reel publisher over its service binding (to /api/v1).
 *
 * The Worker makes a random token when it starts and keeps it only in this
 * isolate's memory. It adds the token to the internal requests it makes, and
 * strips the header from every request that arrives from the internet, which
 * is also refused for these paths before Next.js sees it. A route that calls
 * isInternalCall therefore answers only calls made inside this Worker.
 */

import { timingSafeEqual } from "node:crypto";

export const INTERNAL_HEADER = "x-openreply-internal";
export const INTERNAL_TOKEN_SYMBOL = Symbol.for("openreply.internal-token");

/** Paths only internal calls may reach. The public fetch handler 404s them. */
export const INTERNAL_PATH_PREFIXES = ["/api/v1", "/api/internal"];

export function isInternalPath(pathname: string): boolean {
  const path = pathname.toLowerCase();
  return INTERNAL_PATH_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`)
  );
}

function workerToken(): string | null {
  const token = (globalThis as Record<symbol, unknown>)[INTERNAL_TOKEN_SYMBOL];
  return typeof token === "string" && token.length >= 32 ? token : null;
}

export function isInternalCall(request: Request): boolean {
  const token = workerToken();
  const header = request.headers.get(INTERNAL_HEADER);
  if (!token || !header) return false;
  const a = Buffer.from(header);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
