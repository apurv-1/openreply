/**
 * Guard for the internal /api/v1 API, which only the reel publisher calls.
 *
 * Two checks apply, in this order:
 * 1. The request must come from inside this Worker (lib/cloudflare/internal.ts).
 *    On Cloudflare that means the publisher's service binding, through the
 *    InternalApi entrypoint in cloudflare/worker.ts. A request from the
 *    internet is refused with a 404 before Next.js sees it, and refused again
 *    here, so the public hostname never exposes these routes.
 * 2. The bearer token must match OPENREPLY_API_KEY, which must have at least
 *    32 characters. A missing or short key refuses every request, instead of
 *    accepting "Bearer undefined".
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { isInternalCall } from "@/lib/cloudflare/internal";

// Generated with `openssl rand -hex 32`; a short value is refused.
const MIN_SECRET_LENGTH = 32;

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/**
 * Compares the Authorization header with `Bearer <secret>` in constant time.
 * Both sides are hashed first, so the comparison does not depend on length.
 */
export function bearerMatches(header: string | null, secret: string): boolean {
  if (!header || !secret) return false;
  return timingSafeEqual(sha256(header), sha256(`Bearer ${secret}`));
}

/** Returns a response to send when the /api/v1 request is refused, or null when it may proceed. */
export function authorizeInternalApi(request: NextRequest): NextResponse | null {
  if (!isInternalCall(request)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const key = process.env.OPENREPLY_API_KEY;
  if (!key || key.length < MIN_SECRET_LENGTH) {
    return NextResponse.json(
      {
        success: false,
        error: `OPENREPLY_API_KEY is not configured (it needs at least ${MIN_SECRET_LENGTH} characters)`,
      },
      { status: 503 }
    );
  }

  if (!bearerMatches(request.headers.get("authorization"), key)) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }
  return null;
}
