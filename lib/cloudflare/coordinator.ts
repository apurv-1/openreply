/**
 * Access to the Coordinator Durable Object (cloudflare/coordinator.ts), which
 * holds the counters, short-lived values and locks that Redis held on the Mac.
 *
 * Each scope is its own Durable Object instance. Calls on one instance run one
 * at a time, so a scope is also the unit of atomicity: keep keys that must be
 * checked together in the same scope, and unrelated keys in different scopes
 * so they never wait on each other.
 */

import { cloudflareEnv, type CoordinatorStub } from "./env";

export function coordinator(scope: string): CoordinatorStub {
  return cloudflareEnv().COORDINATOR.getByName(scope);
}

export class LockUnavailableError extends Error {
  constructor(lock: string) {
    super(`Timed out waiting for lock ${lock}`);
    this.name = "LockUnavailableError";
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Runs `fn` while holding `lock` in `scope`, the way a Postgres advisory lock
 * serialised the same work on the Mac. Waits up to `waitMs` for the lock and
 * throws LockUnavailableError after that, so the caller fails (and its queue
 * job retries) instead of running unguarded.
 *
 * The lock is a lease. If this Worker dies inside `fn`, the lock frees itself
 * after `leaseMs`, so `leaseMs` must be longer than `fn` can take.
 */
export async function withLock<T>(
  scope: string,
  lock: string,
  fn: () => Promise<T>,
  options: { leaseMs?: number; waitMs?: number } = {}
): Promise<T> {
  const leaseMs = options.leaseMs ?? 60_000;
  // Each try is a subrequest, of which an invocation has few, so the waits
  // start long and the total is short: about six tries in five seconds.
  const waitMs = options.waitMs ?? 5_000;
  const stub = coordinator(scope);
  const owner = crypto.randomUUID();
  const deadline = Date.now() + waitMs;
  let delay = 200;
  while (!(await stub.acquire(lock, owner, leaseMs))) {
    if (Date.now() + delay > deadline) throw new LockUnavailableError(lock);
    await sleep(delay);
    delay = Math.min(delay * 2, 1_000);
  }
  try {
    return await fn();
  } finally {
    await stub.release(lock, owner).catch(() => {});
  }
}
