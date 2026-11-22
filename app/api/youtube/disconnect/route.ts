/**
 * POST /api/youtube/disconnect {youtubeChannelId}
 *
 * Removes a channel from the workspace. Its campaigns and reply logs are
 * deleted with it, the same as disconnecting an Instagram account.
 */

import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import {
  canManageWorkspace,
  getCurrentWorkspaceContext,
} from "@/lib/workspace-access";

export async function POST(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  if (!canManageWorkspace(context.role)) {
    return NextResponse.json(
      { success: false, error: "Only owners and admins can disconnect channels" },
      { status: 403 }
    );
  }

  const body = await request.json().catch(() => ({}));
  const youtubeChannelId =
    typeof body.youtubeChannelId === "string" ? body.youtubeChannelId : null;
  if (!youtubeChannelId) {
    return NextResponse.json(
      { success: false, error: "Missing youtubeChannelId" },
      { status: 400 }
    );
  }

  await prisma.youTubeChannel.deleteMany({
    where: { id: youtubeChannelId, workspaceId: context.workspaceId },
  });

  return NextResponse.json({ success: true });
}
