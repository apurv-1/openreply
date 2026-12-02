import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { getRequestIp, hashClickIp } from "@/lib/tracking/server";
import { firstAtEdge } from "@/lib/cloudflare/edge-once";

// One click per visitor and link in this window. A visitor who taps twice is
// one click, and a script that requests the link in a loop cannot spend the
// database's daily write allowance.
const CLICK_WINDOW_SECONDS = 10 * 60;

/**
 * One visitor's address for counting. An IPv6 client is given a whole /64,
 * so it counts by that prefix; otherwise one host could look like millions of
 * visitors and spend the database's daily writes.
 */
function visitorKey(ip: string | null): string | null {
  if (!ip || !ip.includes(":")) return ip;
  // Expand "::" to the zero groups it stands for, then keep the first four.
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const headGroups = head.split(":").filter(Boolean);
  const tailGroups = ip.includes("::") ? tail.split(":").filter(Boolean) : [];
  const zeros = Array(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill("0");
  const groups = ip.includes("::") ? [...headGroups, ...zeros, ...tailGroups] : headGroups;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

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

  const ipHash = hashClickIp(visitorKey(getRequestIp(request)));
  if (await firstAtEdge(`click:${trackedLink.id}:${ipHash ?? "unknown"}`, CLICK_WINDOW_SECONDS)) {
    await prisma.linkClick.create({
      data: {
        workspaceId: trackedLink.workspaceId,
        automationId: trackedLink.automationId,
        instagramAccountId,
        trackedLinkId: trackedLink.id,
        ipHash,
        // Capped, so a client cannot fill the database with long headers.
        userAgent: request.headers.get("user-agent")?.slice(0, 256) ?? null,
        referrer: request.headers.get("referer")?.slice(0, 512) ?? null,
      },
    });
  }

  return NextResponse.redirect(trackedLink.destinationUrl, { status: 302 });
}
