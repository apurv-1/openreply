/**
 * Prisma on Cloudflare D1.
 *
 * Each request, queue message and cron job gets its own PrismaClient, bound
 * to that invocation's D1 binding. A client shared across invocations could
 * carry one request's I/O into another, which workerd forbids, and the
 * binding passed in counts subrequests per invocation (cloudflare/worker.ts).
 *
 * D1 has no interactive transactions: Prisma's D1 adapter runs
 * `$transaction` as separate statements without rollback. Code here does not
 * rely on transactions; atomic steps are single conditional statements, and
 * work that must not interleave takes a Coordinator lock instead.
 */

import { PrismaD1 } from "@prisma/adapter-d1";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { PrismaClient } from "@/app/generated/prisma/client";

const clients = new WeakMap<object, PrismaClient>();

export function getPrisma(): PrismaClient {
  const { env, ctx } = getCloudflareContext();
  let client = clients.get(ctx);
  if (!client) {
    const db = (env as unknown as { DB: ConstructorParameters<typeof PrismaD1>[0] }).DB;
    client = new PrismaClient({ adapter: new PrismaD1(db) });
    clients.set(ctx, client);
  }
  return client;
}

export const prisma = new Proxy({} as PrismaClient, {
  get(_target, prop, receiver) {
    return Reflect.get(getPrisma(), prop, receiver);
  },
});
