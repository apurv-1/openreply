/**
 * GET /api/youtube/connect
 *
 * Starts connecting a YouTube channel. Google sends the browser back to
 * GOOGLE_REDIRECT_URI, which is a loopback address on the machine that runs
 * openreply, so this button only works from a browser on that machine.
 */

import { NextResponse } from "next/server";
import {
  canManageWorkspace,
  getCurrentWorkspaceContext,
} from "@/lib/workspace-access";
import { getBaseUrl, getMissingYouTubeOAuthEnv } from "@/lib/env";
import { createOAuthState } from "@/lib/meta/oauth";
import { getRedisConnection } from "@/lib/queue/client";
import {
  buildAuthUrl,
  createPkcePair,
  VERIFIER_TTL_SECONDS,
  verifierKey,
} from "@/lib/youtube/oauth";

export const dynamic = "force-dynamic";

export async function GET() {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.redirect(`${getBaseUrl()}/login`);
  }
  if (!canManageWorkspace(context.role)) {
    return NextResponse.redirect(`${getBaseUrl()}/settings?youtube=forbidden`);
  }

  const missingEnv = getMissingYouTubeOAuthEnv();
  if (missingEnv.length > 0) {
    return NextResponse.redirect(
      `${getBaseUrl()}/settings?youtube=misconfigured&missing=${encodeURIComponent(
        missingEnv.join(",")
      )}`
    );
  }

  const state = createOAuthState(context.workspaceId);
  const { verifier, challenge } = createPkcePair();
  await getRedisConnection().set(
    verifierKey(state),
    verifier,
    "EX",
    VERIFIER_TTL_SECONDS
  );

  return NextResponse.redirect(buildAuthUrl(state, challenge));
}
