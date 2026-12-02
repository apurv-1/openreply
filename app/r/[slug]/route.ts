import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { getRequestIp, hashClickIp } from "@/lib/tracking/server";
import { firstAtEdge } from "@/lib/cloudflare/edge-once";

// One click per visitor and link in this window. A visitor who taps twice is
// one click, and a script that requests the link in a loop cannot spend the
// database's daily write allowance.
const CLICK_WINDOW_SECONDS = 10 * 60;

type RedirectRouteProps = {
  params: Promise<{ slug: string }>;
};

export async function GET(request: NextRequest, { params }: RedirectRouteProps) {
  const { slug } = await params;
  const trackedLink = await prisma.trackedLink.findUnique({
    where: { slug },
    select: {
      id: true,
      workspaceId: true,
      automationId: true,
      destinationUrl: true,
      automation: {
        select: {
          instagramAccountId: true,
        },
      },
    },
  });

  if (!trackedLink) {
    return NextResponse.redirect(new URL("/", request.url), { status: 302 });
  }

  // Tracked links only exist on Instagram campaigns, which always have an
  // account. This guard only satisfies the nullable column type.
  const { instagramAccountId } = trackedLink.automation;
  if (instagramAccountId === null) {
    return NextResponse.redirect(trackedLink.destinationUrl, { status: 302 });
  }

  const ipHash = hashClickIp(getRequestIp(request));
  if (await firstAtEdge(`click:${trackedLink.id}:${ipHash ?? "unknown"}`, CLICK_WINDOW_SECONDS)) {
    await prisma.linkClick.create({
      data: {
        workspaceId: trackedLink.workspaceId,
        automationId: trackedLink.automationId,
        instagramAccountId,
        trackedLinkId: trackedLink.id,
        ipHash,
        userAgent: request.headers.get("user-agent"),
        referrer: request.headers.get("referer"),
      },
    });
  }

  return NextResponse.redirect(trackedLink.destinationUrl, { status: 302 });
}
