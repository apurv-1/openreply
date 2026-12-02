import { createHash, randomBytes } from "node:crypto";

export function generateTrackedLinkSlug() {
  return randomBytes(7).toString("base64url");
}

export function hashClickIp(ipAddress: string | null | undefined) {
  if (!ipAddress) return null;

  const salt = process.env.NEXTAUTH_SECRET ?? "campaigncue-click-salt";
  return createHash("sha256").update(`${salt}:${ipAddress}`).digest("hex");
}

/**
 * The client's IP. On Cloudflare, cf-connecting-ip is set by Cloudflare's edge
 * and cannot be supplied by the client, while x-forwarded-for can; trusting
 * that first would let a script look like a new visitor on every request.
 */
export function getRequestIp(request: Request) {
  const fromCloudflare = request.headers.get("cf-connecting-ip");
  if (fromCloudflare) return fromCloudflare.trim();

  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) {
    return forwardedFor.split(",")[0]?.trim() ?? null;
  }

  return request.headers.get("x-real-ip") ?? null;
}
