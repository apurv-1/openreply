/**
 * The Cloudflare bindings the app uses, read from the request's context.
 *
 * OpenNext (cloudflare/worker.ts) runs every request, queue message and cron
 * job inside a context that holds the Worker's env, so this works the same in
 * routes, server components and jobs.
 *
 * The types are narrow on purpose: they describe only what the app calls, so
 * the app does not take the Workers runtime types into its DOM-typed build.
 */

import { getCloudflareContext } from "@opennextjs/cloudflare";
import type { D1Database } from "@cloudflare/workers-types";
import type { DmQueueJob, QueueEnvelope, ScheduledJob } from "@/lib/queue/types";

export interface QueueBinding<Body> {
  send(body: Body, options?: { delaySeconds?: number }): Promise<void>;
  sendBatch(
    messages: { body: Body; delaySeconds?: number }[]
  ): Promise<void>;
}

/** The RPC methods of cloudflare/coordinator.ts, as the app sees them. */
export interface CoordinatorStub {
  reserve(
    key: string,
    units: number,
    cap: number,
    ttlMs: number
  ): Promise<{ reserved: boolean; total: number }>;
  count(key: string): Promise<number>;
  put(key: string, value: string, ttlMs: number): Promise<void>;
  putIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean>;
  get(key: string): Promise<string | null>;
  getMany(keys: string[]): Promise<(string | null)[]>;
  take(key: string): Promise<string | null>;
  delete(key: string): Promise<void>;
  acquire(lock: string, owner: string, leaseMs: number): Promise<boolean>;
  beginJob(
    id: string,
    owner: string,
    leaseMs: number,
    maxStarts: number,
    startsTtlMs: number,
    attempt?: number
  ): Promise<"duplicate" | "busy" | "exhausted" | "started">;
  finishJob(
    id: string,
    owner: string,
    doneTtlMs: number | null,
    nextAttempt?: number | null,
    nextTtlMs?: number
  ): Promise<void>;
  release(lock: string, owner: string): Promise<void>;
}

export interface OpenReplyEnv {
  DB: D1Database;
  DM_QUEUE: QueueBinding<QueueEnvelope<DmQueueJob>>;
  JOBS_QUEUE: QueueBinding<QueueEnvelope<ScheduledJob>>;
  COORDINATOR: { getByName(name: string): CoordinatorStub };
  OUTBOUND_ENABLED?: string;
}

export function cloudflareEnv(): OpenReplyEnv {
  return getCloudflareContext().env as unknown as OpenReplyEnv;
}

/** The current request's ExecutionContext, for waitUntil. */
export function executionContext(): { waitUntil(promise: Promise<unknown>): void } {
  return getCloudflareContext().ctx;
}
