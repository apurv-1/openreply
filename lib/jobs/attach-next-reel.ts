import { prisma } from "@/lib/db/client";
import { getUserMedia, type InstagramMedia } from "@/lib/meta/client";
import { decryptToken } from "@/lib/meta/oauth";
import { ContinueLater, hasBudgetFor } from "@/lib/cloudflare/budget";

/**
 * Binds "next reel" campaigns to a real post.
 *
 * Instagram sends no webhook when a new media is published, so we poll: for
 * every campaign awaiting the creator's next reel, find the earliest reel that
 * was posted after the campaign was created and attach the campaign to it.
 * Runs every 15 minutes from the cron tick, so the campaign goes live within
 * one tick of the reel being posted.
 */

function isReel(media: InstagramMedia): boolean {
  return media.media_product_type === "REELS";
}

// The media request plus one update per campaign, for a typical account.
const SUBREQUESTS_PER_ACCOUNT = 6;

/** `after` is the last account a previous run finished (ContinueLater). */
export async function attachNextReel(
  after?: string
): Promise<{ checked: number; bound: number; failedAccounts: number }> {
  const pending = await prisma.automation.findMany({
    where: { pendingNextReel: true, platform: "INSTAGRAM" },
    include: { instagramAccount: true },
  });

  // Group by connected account so we fetch each account's media only once.
  const byAccount = new Map<
    string,
    { account: (typeof pending)[number]["instagramAccount"]; automations: typeof pending }
  >();
  for (const automation of pending) {
    const key = automation.instagramAccountId;
    if (key === null) continue;
    const entry = byAccount.get(key);
    if (entry) entry.automations.push(automation);
    else byAccount.set(key, { account: automation.instagramAccount, automations: [automation] });
  }

  let bound = 0;
  let checked = 0;
  const failures: string[] = [];

  // In id order, so a continuation can resume after the last account done.
  const accounts = [...byAccount.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .filter(([accountId]) => after === undefined || accountId > after);

  let lastDone: string | undefined;
  for (const [accountId, { account, automations }] of accounts) {
    // At least one account per run, so every continuation makes progress.
    if (lastDone !== undefined && !hasBudgetFor(SUBREQUESTS_PER_ACCOUNT + automations.length)) {
      throw new ContinueLater("attach-next-reel has more accounts", lastDone);
    }
    lastDone = accountId;
    checked += automations.length;
    if (!account?.accessToken) continue;

    let reels: InstagramMedia[];
    try {
      const token = decryptToken(account.accessToken);
      const media = await getUserMedia(token, 25);
      reels = media
        .filter(isReel)
        .sort(
          (a, b) =>
            new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
        );
    } catch (err) {
      failures.push(account.id);
      console.error("[attach-next-reel] media fetch failed", account.id, err);
      continue;
    }

    for (const automation of automations) {
      // The "next" reel = the earliest one posted after the campaign was created.
      const nextReel = reels.find(
        (reel) => new Date(reel.timestamp) > automation.createdAt
      );
      if (!nextReel) continue;

      // Only while still pending, so a campaign edited meanwhile keeps its post.
      const { count } = await prisma.automation.updateMany({
        where: { id: automation.id, pendingNextReel: true },
        data: {
          postId: nextReel.id,
          postUrl: nextReel.permalink ?? null,
          pendingNextReel: false,
        },
      });
      bound += count;
    }
  }

  return { checked, bound, failedAccounts: failures.length };
}
