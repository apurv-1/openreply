import { prisma } from "@/lib/db/client";
import { decryptToken } from "@/lib/meta/oauth";
import { getUserInfo } from "@/lib/meta/client";
import {
  backfillFollowerHistory,
  recordFollowerSnapshot,
} from "@/lib/reports/follower-history";
import { ContinueLater, hasBudgetFor } from "@/lib/cloudflare/budget";

// Profile request, snapshot write, count, and a first-time backfill.
const SUBREQUESTS_PER_ACCOUNT = 10;

/**
 * Records one follower total per connected account per day. Runs daily at
 * 07:00 UTC.
 *
 * Instagram retains only ~30 days of account insights, so this job is the only
 * source of longer-range follower history. Missing a run loses that day
 * permanently; there is no way to backfill beyond the insights window. A rerun
 * on the same day overwrites that day's row, so retrying is safe.
 */
/** `after` is the last account a previous run finished (ContinueLater). */
export async function snapshotFollowers(after?: string): Promise<{
  accounts: number;
  recorded: number;
  backfilled: number;
  failures: number;
}> {
  const accounts = await prisma.instagramAccount.findMany({
    where: {
      accessToken: { not: "" },
      ...(after !== undefined ? { id: { gt: after } } : {}),
    },
    select: { id: true, workspaceId: true, username: true, instagramId: true, accessToken: true },
    orderBy: { id: "asc" },
  });

  let recorded = 0;
  let backfilled = 0;
  let failures = 0;

  let lastDone: string | undefined;
  for (const account of accounts) {
    // At least one account per run, so every continuation makes progress.
    if (lastDone !== undefined && !hasBudgetFor(SUBREQUESTS_PER_ACCOUNT)) {
      throw new ContinueLater("snapshot-followers has more accounts", lastDone);
    }
    lastDone = account.id;
    try {
      const token = decryptToken(account.accessToken);
      const info = await getUserInfo(token);

      if (typeof info.followers_count !== "number") {
        failures += 1;
        continue;
      }

      await recordFollowerSnapshot(account.id, info.followers_count);
      recorded += 1;

      // First time we see this account, try to recover the last 30 days.
      const existing = await prisma.followerSnapshot.count({
        where: { instagramAccountId: account.id },
      });
      if (existing <= 1) {
        backfilled += await backfillFollowerHistory(
          account.id,
          token,
          account.instagramId,
          info.followers_count
        );
      }
    } catch (err) {
      failures += 1;
      const reason = err instanceof Error ? err.message : "Unknown error";
      await prisma.operationalEvent
        .create({
          data: {
            source: "SYSTEM",
            level: "WARNING",
            workspaceId: account.workspaceId,
            message: "Follower snapshot failed",
            payload: { username: account.username, reason },
          },
        })
        .catch(() => {});
    }
  }

  return { accounts: accounts.length, recorded, backfilled, failures };
}
