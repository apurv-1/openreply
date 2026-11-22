/**
 * Guards for routes that only machines on this host may call: the cron routes
 * and the internal /api/v1 API.
 *
 * Two checks apply, in this order:
 * 1. Requests that came through the Cloudflare tunnel are refused with a 404,
 *    so the public hostname never exposes these routes, whatever the bearer.
 * 2. The bearer token must match a configured secret of at least 32
 *    characters. A missing or short secret refuses every request, instead of
 *    accepting "Bearer undefined".
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";

// Both secrets are generated with `openssl rand -hex 32`; a short value is refused.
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

/**
 * Cloudflare's edge adds cf-ray and cf-connecting-ip to every request it
 * forwards through the tunnel. A request without them reached the app directly,
 * from this host or the internal Docker network.
 */
export function cameThroughTunnel(request: NextRequest): boolean {
  return (
    request.headers.has("cf-connecting-ip") || request.headers.has("cf-ray")
  );
}

function notFound(): NextResponse {
  return NextResponse.json({ error: "Not found" }, { status: 404 });
}

function unauthorized(): NextResponse {
  return NextResponse.json(
    { success: false, error: "Unauthorized" },
    { status: 401 }
  );
}

/** Returns a response to send when the cron request is refused, or null when it may proceed. */
export function authorizeCron(request: NextRequest): NextResponse | null {
  if (cameThroughTunnel(request)) return notFound();

  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < MIN_SECRET_LENGTH) {
    return NextResponse.json(
      {
        success: false,
        error: `CRON_SECRET is not configured (it needs at least ${MIN_SECRET_LENGTH} characters)`,
      },
      { status: 503 }
    );
  }

  if (!bearerMatches(request.headers.get("authorization"), secret)) {
    return unauthorized();
  }
  return null;
}

/** Returns a response to send when the /api/v1 request is refused, or null when it may proceed. */
export function authorizeInternalApi(request: NextRequest): NextResponse | null {
  if (cameThroughTunnel(request)) return notFound();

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
    return unauthorized();
  }
  return null;
}
