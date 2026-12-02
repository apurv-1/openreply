/**
 * GET /api/youtube/callback
 *
 * Google returns here after the owner approves access. The request arrives on
 * the loopback address in GOOGLE_REDIRECT_URI, while the session cookie
 * belongs to the public hostname, so this route cannot read a session. It is
 * still safe for three reasons:
 *   - the state is signed with NEXTAUTH_SECRET and is only issued to a
 *     signed-in admin of that workspace (app/api/youtube/connect),
 *   - the state expires after 10 minutes, and its verifier is deleted on first
 *     use, so it works once,
 *   - PKCE ties the code to a verifier that never left the server.
 */

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { getBaseUrl } from "@/lib/env";
import { encryptToken, verifyOAuthState } from "@/lib/meta/oauth";
import { coordinator } from "@/lib/cloudflare/coordinator";
import { getMyChannel } from "@/lib/youtube/client";
import { exchangeCode, OAUTH_SCOPE, verifierKey } from "@/lib/youtube/oauth";

export const dynamic = "force-dynamic";

function settings(query: string): NextResponse {
  return NextResponse.redirect(`${getBaseUrl()}/settings?${query}`);
}

export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const rawState = params.get("state");
  const state = verifyOAuthState(rawState);
  const code = params.get("code");

  if (params.get("error")) return settings("youtube=denied");
  if (!rawState || !state || !code) return settings("youtube=invalid");

  // Taking the verifier deletes it, so each sign-in attempt is single-use.
  const verifier = await coordinator(OAUTH_SCOPE).take(verifierKey(rawState));
  if (!verifier) return settings("youtube=invalid");

  try {
    const tokens = await exchangeCode(code, verifier);
    if (!tokens.refreshToken) {
      throw new Error(
        "Google returned no refresh token. Remove openreply's access at myaccount.google.com/permissions and connect again."
      );
    }

    const channel = await getMyChannel(tokens.accessToken);
    if (!channel) {
      throw new Error("This Google account has no YouTube channel.");
    }

    // A channel belongs to one workspace, the same rule as Instagram accounts.
    const existing = await prisma.youTubeChannel.findUnique({
      where: { channelId: channel.id },
      select: { workspaceId: true },
    });
    if (existing && existing.workspaceId !== state.workspaceId) {
      return settings("youtube=already_connected");
    }

    const refreshToken = encryptToken(tokens.refreshToken);
    await prisma.youTubeChannel.upsert({
      where: { channelId: channel.id },
      create: {
        workspaceId: state.workspaceId,
        channelId: channel.id,
        title: channel.title,
        refreshToken,
        scope: tokens.scope,
      },
      update: {
        title: channel.title,
        refreshToken,
        scope: tokens.scope,
        tokenError: null,
      },
    });

    return settings("youtube=connected");
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("[YouTube Callback] Error:", message);
    await prisma.operationalEvent
      .create({
        data: {
          source: "SYSTEM",
          level: "ERROR",
          workspaceId: state.workspaceId,
          message: "YouTube connection failed",
          payload: { reason: message },
        },
      })
      .catch(() => {});
    return settings(
      `youtube=failed&reason=${encodeURIComponent(message.slice(0, 200))}`
    );
  }
}
