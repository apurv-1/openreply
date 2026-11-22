/** GET /api/youtube/channels: the workspace's connected YouTube channels. */

import { NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";

export const dynamic = "force-dynamic";

export async function GET() {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const channels = await prisma.youTubeChannel.findMany({
    where: { workspaceId },
    orderBy: { connectedAt: "desc" },
    select: {
      id: true,
      channelId: true,
      title: true,
      connectedAt: true,
      tokenError: true,
    },
  });

  return NextResponse.json({
    success: true,
    data: channels.map((channel) => ({
      ...channel,
      connected: channel.tokenError === null,
    })),
  });
}
