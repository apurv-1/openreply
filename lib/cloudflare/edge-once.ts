/**
 * Once per window, decided at the edge without spending a daily quota.
 *
 * Public routes that anyone can call (the tracked-link redirect, an unsigned
 * webhook) must not cost a D1 write or a Durable Object request each time:
 * the free plan caps both per day, and the DM jobs need them. This uses the
 * Cache API instead, which has no daily cap. It is per data center and
 * best-effort, which is enough to stop a flood from writing a row per request.
 *
 * Returns true for the first call per key in each window. Outside the Workers
 * runtime (tests, build) it always returns true.
 */

const ORIGIN = "https://edge-once.openreply.internal/";

interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

function edgeCache(): EdgeCache | null {
  const caches = (globalThis as { caches?: { default?: EdgeCache } }).caches;
  return caches?.default ?? null;
}

export async function firstAtEdge(key: string, windowSeconds: number): Promise<boolean> {
  const cache = edgeCache();
  if (!cache) return true;
  const bucket = Math.floor(Date.now() / 1000 / windowSeconds);
  const request = new Request(`${ORIGIN}${encodeURIComponent(key)}/${bucket}`);
  try {
    if (await cache.match(request)) return false;
    await cache.put(
      request,
      new Response("1", { headers: { "cache-control": `max-age=${windowSeconds}` } })
    );
    return true;
  } catch {
    // A cache failure must not block the request; count it as the first.
    return true;
  }
}
