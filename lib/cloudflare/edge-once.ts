/**
 * Once per window, decided at the edge without spending a daily quota.
 *
 * Public routes that anyone can call (the tracked-link redirect, an unsigned
 * webhook) must not cost a D1 write or a Durable Object request each time:
 * the free plan caps both per day, and the DM jobs need them. This uses the
 * Cache API instead, which has no daily cap. It is per data center and
 * best-effort, backed by a per-isolate memory of recent keys, which is enough
 * to stop a flood from writing a row per request.
 *
 * Returns true for the first call per key in each window. Outside the Workers
 * runtime (tests, build) it always returns true.
 */

// Keys live under the app's own hostname: the Cache API stores entries for the
// zone the Worker serves, and a key on a foreign hostname may not be kept.
function keyOrigin(): string {
  const base = process.env.NEXTAUTH_URL ?? "https://openreply.invalid";
  return `${new URL(base).origin}/__edge-once/`;
}

// Recent keys this isolate has already let through, per cache. The edge cache
// takes a moment to show a fresh entry, so rapid repeats are caught here first.
const seenByCache = new WeakMap<EdgeCache, Map<string, number>>();
const SEEN_HERE_LIMIT = 1000;

function firstInIsolate(cache: EdgeCache, key: string, expiresAt: number): boolean {
  let seenHere = seenByCache.get(cache);
  if (!seenHere) {
    seenHere = new Map();
    seenByCache.set(cache, seenHere);
  }
  const now = Date.now();
  const until = seenHere.get(key);
  if (until !== undefined && until > now) return false;
  if (seenHere.size >= SEEN_HERE_LIMIT) {
    for (const [k, v] of seenHere) if (v <= now) seenHere.delete(k);
    if (seenHere.size >= SEEN_HERE_LIMIT) seenHere.clear();
  }
  seenHere.set(key, expiresAt);
  return true;
}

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
  if (!firstInIsolate(cache, `${key}/${bucket}`, (bucket + 1) * windowSeconds * 1000)) {
    return false;
  }
  const request = new Request(`${keyOrigin()}${encodeURIComponent(key)}/${bucket}`);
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
