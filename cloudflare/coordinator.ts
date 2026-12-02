/**
 * Coordinator: the small pieces of shared state that Redis held on the Mac.
 *
 * - counters with a cap and an expiry: Meta's hourly DM limit per account, the
 *   daily YouTube quota, the per-sweep reply cap, one-per-window event logging;
 * - values with an expiry, read once: the YouTube OAuth PKCE verifier;
 * - leased locks: one campaign per post, one public reply choice at a time,
 *   and one consumer per queue job.
 *
 * Each named instance is a Durable Object, so every call on one instance runs
 * alone and in order. That is what makes check-then-write atomic here, the
 * way a Lua script was atomic in Redis. Callers pick the instance by name
 * (lib/cloudflare/coordinator.ts), so unrelated keys never queue behind each
 * other.
 *
 * Expired rows are treated as absent on read and removed a few at a time on
 * write, so storage stays small without a sweeper.
 */

import { DurableObject } from "cloudflare:workers";

type Row = { value: string; expires_at: number | null };

const CLEANUP_BATCH = 50;

export class Coordinator extends DurableObject {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS entries (
         key TEXT PRIMARY KEY,
         value TEXT NOT NULL,
         expires_at INTEGER
       )`
    );
    this.sql.exec(
      "CREATE INDEX IF NOT EXISTS entries_expires_at ON entries (expires_at)"
    );
  }

  private read(key: string, now: number): string | null {
    const rows = this.sql
      .exec<Row>("SELECT value, expires_at FROM entries WHERE key = ?", key)
      .toArray();
    const row = rows[0];
    if (!row) return null;
    if (row.expires_at !== null && row.expires_at <= now) return null;
    return row.value;
  }

  private write(key: string, value: string, ttlMs: number | null, now: number) {
    const expiresAt = ttlMs === null ? null : now + ttlMs;
    this.sql.exec(
      `INSERT INTO entries (key, value, expires_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`,
      key,
      value,
      expiresAt
    );
    this.sql.exec(
      `DELETE FROM entries WHERE key IN (
         SELECT key FROM entries WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT ?
       )`,
      now,
      CLEANUP_BATCH
    );
  }

  private remove(key: string) {
    this.sql.exec("DELETE FROM entries WHERE key = ?", key);
  }

  /**
   * Adds `units` to the counter unless the total would pass `cap`. A new
   * counter expires `ttlMs` after it is created; later additions keep that
   * expiry, so the window is fixed, like Redis INCR plus EXPIRE on first use.
   */
  reserve(
    key: string,
    units: number,
    cap: number,
    ttlMs: number
  ): { reserved: boolean; total: number } {
    const now = Date.now();
    const rows = this.sql
      .exec<Row>("SELECT value, expires_at FROM entries WHERE key = ?", key)
      .toArray();
    const row = rows[0];
    const live = row && (row.expires_at === null || row.expires_at > now);
    const used = live ? Number(row.value) || 0 : 0;
    if (used + units > cap) return { reserved: false, total: used };
    const total = used + units;
    if (live) {
      this.sql.exec("UPDATE entries SET value = ? WHERE key = ?", String(total), key);
    } else {
      this.write(key, String(total), ttlMs, now);
    }
    return { reserved: true, total };
  }

  /** The counter's current total, 0 when absent or expired. */
  count(key: string): number {
    return Number(this.read(key, Date.now())) || 0;
  }

  /** Sets the value with an expiry, replacing any value. */
  put(key: string, value: string, ttlMs: number): void {
    this.write(key, value, ttlMs, Date.now());
  }

  /** Sets the value only when the key is absent or expired. True when it was set. */
  putIfAbsent(key: string, value: string, ttlMs: number): boolean {
    const now = Date.now();
    if (this.read(key, now) !== null) return false;
    this.write(key, value, ttlMs, now);
    return true;
  }

  /** The value, or null when absent or expired. */
  get(key: string): string | null {
    return this.read(key, Date.now());
  }

  /** Several values at once, null for each absent or expired key. One request. */
  getMany(keys: string[]): (string | null)[] {
    const now = Date.now();
    return keys.map((key) => this.read(key, now));
  }

  /** Returns the value and deletes it, so it can be used once. */
  take(key: string): string | null {
    const value = this.read(key, Date.now());
    this.remove(key);
    return value;
  }

  delete(key: string): void {
    this.remove(key);
  }

  /**
   * Takes the lock for `owner` until `leaseMs` from now. True when the lock
   * was free, had expired, or is already this owner's (the lease is renewed).
   * The lease means a holder that died never blocks the key for long.
   */
  acquire(lock: string, owner: string, leaseMs: number): boolean {
    const now = Date.now();
    const holder = this.read(lock, now);
    if (holder !== null && holder !== owner) return false;
    this.write(lock, owner, leaseMs, now);
    return true;
  }

  /**
   * Starts queue job `id` for `owner`, as one step (lib/queue/runner.ts):
   * - "duplicate" when the job already succeeded;
   * - "busy" while another consumer holds its lease;
   * - "exhausted" when it has started `maxStarts` times without finishing,
   *   which means each run was killed; the lease is taken so the caller can
   *   record that and finish the job;
   * - "started" otherwise, with the lease taken and the start counted.
   * A copy whose `attempt` is below the retry already scheduled counts as a
   * duplicate.
   */
  beginJob(
    id: string,
    owner: string,
    leaseMs: number,
    maxStarts: number,
    startsTtlMs: number,
    attempt = 1
  ): "duplicate" | "busy" | "exhausted" | "started" {
    const now = Date.now();
    if (this.read(`done:${id}`, now) !== null) return "duplicate";
    // A copy older than the retry already scheduled is a stray: the scheduled
    // retry carries the job on, so running this one would fork the chain.
    if (attempt < (Number(this.read(`next:${id}`, now)) || 0)) return "duplicate";
    const holder = this.read(`lease:${id}`, now);
    if (holder !== null && holder !== owner) return "busy";
    this.write(`lease:${id}`, owner, leaseMs, now);
    const starts = Number(this.read(`starts:${id}`, now)) || 0;
    if (starts >= maxStarts) return "exhausted";
    this.write(`starts:${id}`, String(starts + 1), startsTtlMs, now);
    return "started";
  }

  /**
   * Ends a run of job `id` that reached an outcome: clears its unfinished
   * start count and its lease, with `doneTtlMs` marks it done so it never runs
   * again, and with `nextAttempt` records the retry that was scheduled.
   */
  finishJob(
    id: string,
    owner: string,
    doneTtlMs: number | null,
    nextAttempt: number | null = null,
    nextTtlMs = 24 * 60 * 60 * 1000
  ): void {
    const now = Date.now();
    if (doneTtlMs !== null) this.write(`done:${id}`, "1", doneTtlMs, now);
    if (nextAttempt !== null) this.write(`next:${id}`, String(nextAttempt), nextTtlMs, now);
    this.remove(`starts:${id}`);
    if (this.read(`lease:${id}`, now) === owner) this.remove(`lease:${id}`);
  }

  /** Releases the lock if `owner` still holds it. */
  release(lock: string, owner: string): void {
    const holder = this.read(lock, Date.now());
    if (holder === owner) this.remove(lock);
  }
}
