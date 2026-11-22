/**
 * Looks up connected accounts by the id the platform itself uses, for the
 * internal /api/v1 API. The publisher knows an Instagram account by the
 * professional account's user_id, which is what InstagramAccount.instagramId
 * stores (app/api/instagram/callback/route.ts), and a YouTube channel by its
 * channel id.
 */

import type {
  InstagramAccount,
  YouTubeChannel,
} from "@/app/generated/prisma/client";
import { prisma } from "@/lib/db/client";

/** True when the account has a token that has not expired. */
export function isInstagramConnected(
  account: Pick<InstagramAccount, "accessToken" | "tokenExpiresAt">,
  now: Date = new Date()
): boolean {
  if (!account.accessToken) return false;
  return account.tokenExpiresAt === null || account.tokenExpiresAt > now;
}

export function findInstagramAccountByExternalId(
  instagramId: string
): Promise<InstagramAccount | null> {
  return prisma.instagramAccount.findUnique({ where: { instagramId } });
}

/** True until Google rejects the channel's refresh token. */
export function isYouTubeConnected(
  channel: Pick<YouTubeChannel, "tokenError">
): boolean {
  return channel.tokenError === null;
}

export function findYouTubeChannelByExternalId(
  channelId: string
): Promise<YouTubeChannel | null> {
  return prisma.youTubeChannel.findUnique({ where: { channelId } });
}
