/**
 * firstAtEdge: once per window per key, from the edge cache, with an
 * in-isolate memory that catches repeats before the cache shows the entry.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { firstAtEdge } from "../lib/cloudflare/edge-once";

type Cache = { match: ReturnType<typeof vi.fn>; put: ReturnType<typeof vi.fn> };
const globals = globalThis as unknown as { caches?: { default: Cache } };

function install(cache: Cache) {
  globals.caches = { default: cache };
}

afterEach(() => {
  delete globals.caches;
  vi.useRealTimers();
});

describe("firstAtEdge", () => {
  it("is always first outside the Workers runtime", async () => {
    expect(await firstAtEdge("k", 600)).toBe(true);
    expect(await firstAtEdge("k", 600)).toBe(true);
  });

  it("catches repeats in this isolate even when the cache keeps nothing", async () => {
    // A cache that never stores: what a slow or dropped put looks like.
    install({ match: vi.fn(async () => undefined), put: vi.fn(async () => {}) });
    expect(await firstAtEdge("flood", 600)).toBe(true);
    for (let i = 0; i < 20; i += 1) expect(await firstAtEdge("flood", 600)).toBe(false);
  });

  it("uses the cache for repeats another isolate let through", async () => {
    install({ match: vi.fn(async () => new Response("1")), put: vi.fn(async () => {}) });
    expect(await firstAtEdge("seen-elsewhere", 600)).toBe(false);
  });

  it("keys entries under the app's own hostname", async () => {
    vi.stubEnv("NEXTAUTH_URL", "https://openreply-next.clipkit.cloud");
    const put = vi.fn(async () => {});
    install({ match: vi.fn(async () => undefined), put });
    await firstAtEdge("host-check", 600);
    const [request] = put.mock.calls[0] as unknown as [Request];
    expect(new URL(request.url).origin).toBe("https://openreply-next.clipkit.cloud");
    vi.unstubAllEnvs();
  });

  it("lets a key through again in the next window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
    install({ match: vi.fn(async () => undefined), put: vi.fn(async () => {}) });
    expect(await firstAtEdge("windowed", 600)).toBe(true);
    expect(await firstAtEdge("windowed", 600)).toBe(false);
    vi.setSystemTime(new Date("2026-12-02T12:10:01Z"));
    expect(await firstAtEdge("windowed", 600)).toBe(true);
  });
});
