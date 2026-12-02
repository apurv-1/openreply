/**
 * POST /api/internal/jobs
 *
 * Runs one queue message. Only cloudflare/worker.ts calls this, from inside
 * the Worker: the public fetch handler refuses /api/internal before Next.js
 * sees the request, and isInternalCall checks the Worker's in-memory token.
 *
 * 200 means the message is finished with, including when the job failed and
 * a retry was queued. Any other status makes the worker let Cloudflare
 * deliver the message again.
 */

import { NextResponse, type NextRequest } from "next/server";
import { isInternalCall } from "@/lib/cloudflare/internal";
import { recordDeadLetter, runQueueMessage } from "@/lib/queue/runner";
import type { QueueName } from "@/lib/queue/types";

export const dynamic = "force-dynamic";

function isQueueName(value: unknown): value is QueueName | "dead" {
  return value === "dm" || value === "jobs" || value === "dead";
}

export async function POST(request: NextRequest) {
  if (!isInternalCall(request)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const body = (await request.json().catch(() => null)) as {
    queue?: unknown;
    envelope?: { id?: unknown; attempt?: unknown; job?: unknown };
  } | null;
  const envelope = body?.envelope;
  if (
    !body ||
    !isQueueName(body.queue) ||
    !envelope ||
    typeof envelope.id !== "string" ||
    typeof envelope.attempt !== "number" ||
    typeof envelope.job !== "object" ||
    envelope.job === null
  ) {
    // A malformed message never becomes valid; drop it rather than retry.
    console.error("[Jobs] Dropping malformed queue message");
    return NextResponse.json({ result: "malformed" });
  }

  const typed = envelope as Parameters<typeof runQueueMessage>[1];
  if (body.queue === "dead") {
    await recordDeadLetter(typed);
    return NextResponse.json({ result: "recorded" });
  }
  const result = await runQueueMessage(body.queue, typed);
  return NextResponse.json({ result });
}
