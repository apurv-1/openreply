/**
 * An in-memory stand-in for the Workers Cache API's caches.default, keyed by
 * request URL, so the real lib/cloudflare/edge-once.ts runs in tests.
 *
 *   const cache = installEdgeCache();   // in beforeEach
 *   removeEdgeCache();                  // in afterEach
 */

import { vi } from "vitest";

export function installEdgeCache() {
  const store = new Map<string, Response>();
  const cache = {
    store,
    match: vi.fn(async (request: Request) => store.get(request.url)?.clone()),
    put: vi.fn(async (request: Request, response: Response) => {
      store.set(request.url, response);
    }),
  };
  (globalThis as { caches?: unknown }).caches = { default: cache };
  return cache;
}

export function removeEdgeCache(): void {
  delete (globalThis as { caches?: unknown }).caches;
}
