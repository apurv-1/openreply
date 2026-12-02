/**
 * Google OAuth for YouTube channels.
 *
 * openreply uses the same Google "Desktop app" client as the reel publisher.
 * A Desktop client only accepts loopback redirects, so GOOGLE_REDIRECT_URI is
 * http://127.0.0.1:<port>/api/youtube/callback on the machine that runs
 * openreply. A Web client on a public URL later needs only a new value there.
 *
 * The flow uses PKCE (S256): the code Google returns is useless without the
 * verifier, which never leaves the server.
 */

import { createHash, randomBytes } from "crypto";
import { requireEnv } from "@/lib/env";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REQUEST_TIMEOUT_MS = 15_000;

/** Lets openreply list comments on the channel's videos and reply to them. */
export const YOUTUBE_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";

/** A failed call to Google's token endpoint. `code` is Google's `error` field. */
export class YouTubeAuthError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number
  ) {
    super(message);
    this.name = "YouTubeAuthError";
  }

  /** Google rejected the refresh token: it was revoked or has expired. */
  get isInvalidGrant(): boolean {
    return this.code === "invalid_grant";
  }
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** How long a sign-in attempt's verifier is kept: the signed state's own limit. */
export const VERIFIER_TTL_SECONDS = 600;
/** The Coordinator scope that holds PKCE verifiers until the callback. */
export const OAUTH_SCOPE = "oauth";

/** Coordinator key for the PKCE verifier of one sign-in attempt. */
export function verifierKey(state: string): string {
  return `yt:oauth:${createHash("sha256").update(state).digest("hex")}`;
}

export function buildAuthUrl(state: string, codeChallenge: string): string {
  const params = new URLSearchParams({
    client_id: requireEnv("GOOGLE_CLIENT_ID"),
    redirect_uri: requireEnv("GOOGLE_REDIRECT_URI"),
    response_type: "code",
    scope: YOUTUBE_SCOPE,
    // offline plus consent makes Google return a refresh token every time,
    // including when the same Google user connects again.
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  return `${AUTH_URL}?${params.toString()}`;
}

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
};

async function postToken(params: Record<string, string>): Promise<TokenResponse> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = (await response.json().catch(() => ({}))) as TokenResponse;
  if (!response.ok || !data.access_token) {
    const code = data.error ?? `http_${response.status}`;
    throw new YouTubeAuthError(
      `Google token request failed: ${data.error_description ?? code}`,
      code,
      response.status
    );
  }
  return data;
}

export async function exchangeCode(
  code: string,
  verifier: string
): Promise<{
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  scope: string;
}> {
  const data = await postToken({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    client_id: requireEnv("GOOGLE_CLIENT_ID"),
    client_secret: requireEnv("GOOGLE_CLIENT_SECRET"),
    redirect_uri: requireEnv("GOOGLE_REDIRECT_URI"),
  });
  return {
    accessToken: data.access_token!,
    refreshToken: data.refresh_token ?? null,
    expiresIn: data.expires_in ?? 3600,
    scope: data.scope ?? YOUTUBE_SCOPE,
  };
}

export async function refreshAccessToken(
  refreshToken: string
): Promise<{ accessToken: string; expiresIn: number }> {
  const data = await postToken({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: requireEnv("GOOGLE_CLIENT_ID"),
    client_secret: requireEnv("GOOGLE_CLIENT_SECRET"),
  });
  return { accessToken: data.access_token!, expiresIn: data.expires_in ?? 3600 };
}
