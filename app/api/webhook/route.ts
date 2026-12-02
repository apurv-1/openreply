import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { enqueueDmBatch, type EnqueueOptions } from "@/lib/queue/client";
import type { DmQueueJob } from "@/lib/queue/types";
import {
  parseCommentEvents,
  parsePostbackEvents,
  parseReadEvents,
  verifyWebhookSignature,
} from "@/lib/meta/webhook";
import { Prisma } from "@/app/generated/prisma/client";
import { firstAtEdge } from "@/lib/cloudflare/edge-once";

const OPENING_DM_READ_FALLBACK_DELAY_MS = 5 * 60 * 1000;
const SIGNATURE_FAILURE_LOG_WINDOW_SECONDS = 10 * 60;

export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const challenge = searchParams.get("hub.challenge");

  if (mode === "subscribe" && token === process.env.WEBHOOK_VERIFY_TOKEN) {
    return new NextResponse(challenge, { status: 200 });
  }

  return NextResponse.json(
    { success: false, error: "Verification failed" },
    { status: 403 }
  );
}

export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  const signature = request.headers.get("x-hub-signature-256");

  if (!verifyWebhookSignature(rawBody, signature)) {
    // Record the attempt so a signature mismatch is visible rather than a
    // silent 401. This is the common symptom of FACEBOOK_APP_SECRET being
    // set to the wrong app's secret for the webhook's signing key.
    // Anyone on the internet can POST here unsigned, so only the first failure
    // in each window is written, which caps the table near 144 rows a day. The
    // check uses the edge cache, not the Coordinator, so a flood of unsigned
    // POSTs cannot spend the Durable Object requests the DM jobs need.
    if (
      await firstAtEdge(
        "ops:webhook-signature-failed",
        SIGNATURE_FAILURE_LOG_WINDOW_SECONDS
      )
    ) {
      await prisma.operationalEvent
        .create({
          data: {
            source: "SYSTEM",
            level: "WARNING",
            message:
              "Webhook signature verification failed (first in this 10-minute window; later failures in the window are not logged)",
            payload: {
              hadSignatureHeader: Boolean(signature),
              bodyLength: rawBody.length,
              bodyPreview: rawBody.slice(0, 200),
            },
          },
        })
        .catch(() => {});
    }
    return NextResponse.json(
      { success: false, error: "Invalid signature" },
      { status: 401 }
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid JSON" },
      { status: 400 }
    );
  }

  const webhookEvent = await prisma.webhookEvent.create({
    data: {
      object:
        typeof payload === "object" && payload && "object" in payload
          ? String(payload.object)
          : null,
      payload: payload as Prisma.InputJsonValue,
      status: "PENDING",
    },
  });

  try {
    const commentEvents = parseCommentEvents(
      payload as Parameters<typeof parseCommentEvents>[0]
    );
    // Every job of this delivery goes to the queue in one batch at the end, so
    // a busy delivery costs one queue call. The job ids deduplicate a delivery
    // Meta repeats (lib/queue/runner.ts).
    const jobs: { job: DmQueueJob; options: EnqueueOptions }[] = [];
    let workspaceId: string | null = null;

    for (const event of commentEvents) {
      if (workspaceId === null) {
        const account = await prisma.instagramAccount.findUnique({
          where: { instagramId: event.instagramAccountId },
          select: { workspaceId: true },
        });
        workspaceId = account?.workspaceId ?? null;
      }

      jobs.push({
        job: {
          name: "process-comment",
          data: {
            instagramAccountId: event.instagramAccountId,
            commentId: event.commentId,
            commentText: event.commentText,
            commenterId: event.commenterId,
            commenterName: event.commenterName,
            mediaId: event.mediaId,
            ...(event.parentId ? { parentId: event.parentId } : {}),
            source: "WEBHOOK",
          },
        },
        options: { id: `comment_${event.instagramAccountId}_${event.commentId}` },
      });
    }

    // Button taps from opening DMs → deliver the reveal message.
    const postbackEvents = parsePostbackEvents(
      payload as Parameters<typeof parsePostbackEvents>[0]
    );

    for (const event of postbackEvents) {
      jobs.push({
        job: {
          name: "process-postback",
          data: {
            instagramAccountId: event.instagramAccountId,
            userId: event.userId,
            payload: event.payload,
            mid: event.mid,
          },
        },
        options: {
          // The same ids as under BullMQ, so a tap counts once.
          id: `postback_${event.instagramAccountId}_${event.userId}_${(
            event.mid ?? event.payload
          ).replace(/:/g, "_")}`,
        },
      });
    }

    // If a user reads the opening DM and never taps the button, deliver the
    // same next-step DM after five minutes. The worker no-ops this delayed job
    // if a real button tap has already delivered the reveal.
    const readEvents = parseReadEvents(
      payload as Parameters<typeof parseReadEvents>[0]
    );

    // One query for every read event in the delivery: a query per event could
    // run a busy delivery past the invocation's subrequest limit.
    const readers = [...new Set(readEvents.map((event) => event.userId))];
    const openingLogs =
      readers.length === 0
        ? []
        : await prisma.dmLog.findMany({
            where: {
              commenterId: { in: readers },
              status: "SENT",
              automation: {
                isActive: true,
                openingDmEnabled: true,
                instagramAccount: {
                  instagramId: { in: [...new Set(readEvents.map((e) => e.instagramAccountId))] },
                },
              },
            },
            select: {
              commenterId: true,
              automation: {
                select: { id: true, instagramAccount: { select: { instagramId: true } } },
              },
            },
          });

    const scheduled = new Set<string>();
    for (const event of readEvents) {
      for (const log of openingLogs) {
        if (log.commenterId !== event.userId) continue;
        if (log.automation.instagramAccount?.instagramId !== event.instagramAccountId) continue;
        const id = `read_fallback_${event.instagramAccountId}_${event.userId}_${log.automation.id}`;
        if (scheduled.has(id)) continue;
        scheduled.add(id);

        jobs.push({
          job: {
            name: "process-postback",
            data: {
              instagramAccountId: event.instagramAccountId,
              userId: event.userId,
              payload: `reveal:${log.automation.id}`,
              fallback: true,
            },
          },
          options: { id, delayMs: OPENING_DM_READ_FALLBACK_DELAY_MS },
        });
      }
    }

    await enqueueDmBatch(jobs);

    await prisma.webhookEvent.update({
      where: { id: webhookEvent.id },
      data: {
        status: "PROCESSED",
        processedAt: new Date(),
        ...(workspaceId ? { workspaceId } : {}),
      },
    });

    return NextResponse.json({ success: true }, { status: 200 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    await prisma.webhookEvent.update({
      where: { id: webhookEvent.id },
      data: {
        status: "FAILED",
        errorMessage: message,
        processedAt: new Date(),
      },
    });

    return NextResponse.json(
      { success: false, error: "Webhook processing failed" },
      { status: 500 }
    );
  }
}
