import { prisma } from "@/lib/db/client";
import { decryptToken, encryptToken } from "@/lib/meta/oauth";
import { refreshLongLivedToken } from "@/lib/meta/client";
import { ContinueLater, hasBudgetFor } from "@/lib/cloudflare/budget";
import { outboundEnabled } from "@/lib/cloudflare/outbound";

const DAYS_BEFORE_EXPIRY = 10;
// The refresh request, the update and a possible failure event.
const SUBREQUESTS_PER_ACCOUNT = 3;

/**
 * Resets monthly DM usage and refreshes Instagram long-lived tokens that
 * expire within ten days. Runs daily at 05:00 UTC.
 */
export async function refreshTokens(after?: string): Promise<{
  refreshed: number;
  failed: number;
  workspacesReset: number;
  skipped?: "outbound_disabled";
}> {
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const usageReset = await prisma.workspace.updateMany({
    where: { usagePeriodStart: { lt: monthStart } },
    data: { usagePeriodStart: monthStart, dmsSentThisPeriod: 0 },
  });

  // Before the cutover the Mac refreshes the same tokens. Refreshing them here
  // as well would only rotate the copy, so leave it to the Mac.
  if (!outboundEnabled()) {
    return { refreshed: 0, failed: 0, workspacesReset: usageReset.count, skipped: "outbound_disabled" };
  }

  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() + DAYS_BEFORE_EXPIRY);

  // In id order from the cursor, so a continuation resumes after the last
  // account and a failing account is not retried in a loop.
  const accountsToRefresh = await prisma.instagramAccount.findMany({
    where: {
      accessToken: { not: "" },
      tokenExpiresAt: { not: null, lte: cutoffDate },
      ...(after !== undefined ? { id: { gt: after } } : {}),
    },
    select: { id: true, workspaceId: true, username: true, accessToken: true },
    orderBy: { id: "asc" },
  });

  let refreshed = 0;
  let failed = 0;
  let lastDone: string | undefined;
  for (const account of accountsToRefresh) {
    // At least one account per run, so every continuation makes progress.
    if (lastDone !== undefined && !hasBudgetFor(SUBREQUESTS_PER_ACCOUNT)) {
      throw new ContinueLater("refresh-tokens has more accounts", lastDone);
    }
    lastDone = account.id;
    try {
      const currentToken = decryptToken(account.accessToken);
      const { accessToken: newToken, expiresIn } =
        await refreshLongLivedToken(currentToken);
      await prisma.instagramAccount.update({
        where: { id: account.id },
        data: {
          accessToken: encryptToken(newToken),
          tokenExpiresAt: new Date(Date.now() + expiresIn * 1000),
        },
      });
      refreshed += 1;
    } catch (err) {
      failed += 1;
      const errorMessage = err instanceof Error ? err.message : "Unknown error";
      await prisma.operationalEvent.create({
        data: {
          workspaceId: account.workspaceId,
          source: "TOKEN_REFRESH",
          level: "ERROR",
          message: `Token refresh failed for @${account.username}: ${errorMessage}`,
          payload: { instagramAccountId: account.id, username: account.username },
        },
      });
    }
  }

  return { refreshed, failed, workspacesReset: usageReset.count };
}
