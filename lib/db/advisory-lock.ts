import type { Prisma } from "@/app/generated/prisma/client";

/**
 * Takes a transaction-scoped Postgres advisory lock on `key`. Other
 * transactions that ask for the same key wait until this one commits or rolls
 * back, and the lock is released then without any further call.
 *
 * Selecting from the function avoids returning its `void` column, which the
 * driver adapter cannot map.
 */
export async function lockForTransaction(
  tx: Prisma.TransactionClient,
  key: string
): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext(${key}))`;
}
