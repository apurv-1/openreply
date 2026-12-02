/**
 * An in-memory stand-in for the Coordinator Durable Object
 * (cloudflare/coordinator.ts), with the same TTL, cap and lease semantics.
 *
 * Each scope is its own instance, as with getByName on the real namespace.
 * Expiry reads Date.now(), so fake timers move it forward.
 *
 * Use it by mocking the Cloudflare env, which keeps the real
 * lib/cloudflare/coordinator.ts (and withLock) in the path:
 *
 *   vi.mock("@/lib/cloudflare/env", async () =>
 *     (await import("./helpers/fake-coordinator")).fakeEnvModule()
 *   );
 */

import { vi } from "vitest";
import type { CoordinatorStub } from "@/lib/cloudflare/env";

type Entry = { value: string; expiresAt: number | null };

export class FakeCoordinator implements CoordinatorStub {
  readonly entries = new Map<string, Entry>();

  private read(key: string): string | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) return null;
    return entry.value;
  }

  private write(key: string, value: string, ttlMs: number | null) {
    this.entries.set(key, {
      value,
      expiresAt: ttlMs === null ? null : Date.now() + ttlMs,
    });
  }

  reserve = vi.fn(async (key: string, units: number, cap: number, ttlMs: number) => {
    const live = this.read(key) !== null;
    const used = live ? Number(this.entries.get(key)!.value) || 0 : 0;
    if (used + units > cap) return { reserved: false, total: used };
    const total = used + units;
    if (live) this.entries.get(key)!.value = String(total);
    else this.write(key, String(total), ttlMs);
    return { reserved: true, total };
  });

  count = vi.fn(async (key: string) => Number(this.read(key)) || 0);

  put = vi.fn(async (key: string, value: string, ttlMs: number) => {
    this.write(key, value, ttlMs);
  });

  putIfAbsent = vi.fn(async (key: string, value: string, ttlMs: number) => {
    if (this.read(key) !== null) return false;
    this.write(key, value, ttlMs);
    return true;
  });

  get = vi.fn(async (key: string) => this.read(key));

  getMany = vi.fn(async (keys: string[]) => keys.map((key) => this.read(key)));

  take = vi.fn(async (key: string) => {
    const value = this.read(key);
    this.entries.delete(key);
    return value;
  });

  delete = vi.fn(async (key: string) => {
    this.entries.delete(key);
  });

  acquire = vi.fn(async (lock: string, owner: string, leaseMs: number) => {
    const holder = this.read(lock);
    if (holder !== null && holder !== owner) return false;
    this.write(lock, owner, leaseMs);
    return true;
  });

  beginJob = vi.fn(
    async (
      id: string,
      owner: string,
      leaseMs: number,
      maxStarts: number,
      startsTtlMs: number,
      attempt = 1
    ): Promise<"duplicate" | "busy" | "exhausted" | "started"> => {
      if (this.read(`done:${id}`) !== null) return "duplicate";
      if (attempt < (Number(this.read(`next:${id}`)) || 0)) return "duplicate";
      const holder = this.read(`lease:${id}`);
      if (holder !== null && holder !== owner) return "busy";
      this.write(`lease:${id}`, owner, leaseMs);
      const starts = Number(this.read(`starts:${id}`)) || 0;
      if (starts >= maxStarts) return "exhausted";
      this.write(`starts:${id}`, String(starts + 1), startsTtlMs);
      return "started";
    }
  );

  finishJob = vi.fn(
    async (
      id: string,
      owner: string,
      doneTtlMs: number | null,
      nextAttempt: number | null = null,
      nextTtlMs = 24 * 60 * 60 * 1000
    ) => {
    if (doneTtlMs !== null) this.write(`done:${id}`, "1", doneTtlMs);
    if (nextAttempt !== null) this.write(`next:${id}`, String(nextAttempt), nextTtlMs);
    this.entries.delete(`starts:${id}`);
    if (this.read(`lease:${id}`) === owner) this.entries.delete(`lease:${id}`);
    }
  );

  release = vi.fn(async (lock: string, owner: string) => {
    if (this.read(lock) === owner) this.entries.delete(lock);
  });
}

export const scopes = new Map<string, FakeCoordinator>();

/** The instance for `scope`, created on first use like a Durable Object. */
export function fakeCoordinator(scope: string): FakeCoordinator {
  let instance = scopes.get(scope);
  if (!instance) {
    instance = new FakeCoordinator();
    scopes.set(scope, instance);
  }
  return instance;
}

/** Forgets every scope. Call in beforeEach. */
export function resetCoordinators(): void {
  scopes.clear();
}

/** Queue bindings that record what was sent. */
export const dmQueue = { send: vi.fn(async () => {}), sendBatch: vi.fn(async () => {}) };
export const jobsQueue = { send: vi.fn(async () => {}), sendBatch: vi.fn(async () => {}) };

/** A replacement for the module @/lib/cloudflare/env. */
export function fakeEnvModule() {
  const env = {
    COORDINATOR: { getByName: (scope: string) => fakeCoordinator(scope) },
    DM_QUEUE: dmQueue,
    JOBS_QUEUE: jobsQueue,
  };
  return {
    cloudflareEnv: () => env,
    executionContext: () => ({ waitUntil: () => {} }),
  };
}
