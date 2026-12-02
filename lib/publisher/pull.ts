/**
 * Pulls campaign requests from the reel publisher and reports the results.
 *
 * The reel publisher runs on Cloudflare, and openreply runs on a Mac that may be
 * off for long periods. The publisher posts reels without waiting for the Mac.
 * It keeps the /api/v1 requests it would have sent to openreply in an outbox.
 * openreply never accepts those requests from the internet. Instead, every few
 * minutes this module:
 *
 * 1. fetches the outbox with GET <PUBLISHER_URL>/openreply/outbox,
 * 2. applies each request in order, through the same code as POST /api/v1/campaigns,
 * 3. sends the results and the current connected accounts back with
 *    POST <PUBLISHER_URL>/openreply/outbox.
 *
 * The POST is also the check-in: it is sent even when the outbox is empty, so
 * the publisher knows the Mac is on and which accounts openreply has.
 * Every request is safe to apply twice, because creating a campaign is
 * create-or-get per account and post. A result that never reaches the
 * publisher therefore only means the request is applied again next time.
 */

import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { isInstagramConnected, isYouTubeConnected } from "@/lib/campaigns/accounts";
import { applyV1CampaignRequest, type V1Result } from "@/lib/campaigns/v1";
import { firstInWindow } from "@/lib/ops/first-in-window";

export const DEFAULT_PUBLISHER_URL = "https://openreply.clipkit.cloud/publish";

const MIN_KEY_LENGTH = 32;
const GET_TIMEOUT_MS = 15_000;
// The publisher creates the campaigns it has answers for before it replies to
// a check-in, so the POST gets longer than the GET.
const POST_TIMEOUT_MS = 60_000;
// The outbox holds at most 50 bounded requests and a check-in answer is a few
// bytes, so anything larger than this is not the publisher talking.
const MAX_RESPONSE_BYTES = 1024 * 1024;
const UNREACHABLE_LOG_WINDOW_SECONDS = 60 * 60;
const ERROR_MESSAGE_MAX = 300;

// Limits the publisher enforces on each POST. Going over one gets a 400 for the whole call.
const MAX_OUTBOX_REQUESTS = 50;
const MAX_RESULTS_PER_POST = 100;
const MAX_ACCOUNTS = 20;
const MAX_RESULT_DATA_BYTES = 16 * 1024;
// The publisher accepts 256 KB. The margin covers the JSON around the results.
const MAX_POST_BODY_BYTES = 240 * 1024;

const KEY = /^[0-9a-f]{64}$/;

// The envelope is checked strictly; each request is then checked on its own,
// so one malformed entry is answered with a 400 instead of blocking every pull.
const outboxSchema = z.object({
  requests: z.array(z.unknown()).max(MAX_OUTBOX_REQUESTS),
  server_time: z.string(),
});

const requestSchema = z.object({
  key: z.string().regex(KEY),
  method: z.string().min(1).max(16),
  path: z.string().min(1).max(512),
  body: z.record(z.string(), z.unknown()),
});

const checkInResponseSchema = z.object({
  applied: z.number().int().min(0),
  pending: z.number().int().min(0),
});

type OutboxRequest = z.infer<typeof requestSchema>;

export interface AccountReport {
  platform: "instagram" | "youtube";
  externalId: string;
  connected: boolean;
  name?: string;
}

export interface OutboxResult {
  key: string;
  status: number;
  data: unknown;
}

export interface PullSummary {
  /** Requests fetched from the outbox. */
  requests: number;
  /** Results the publisher stored. */
  applied: number;
  /** Results with a status outside 2xx, including handlers that threw. */
  failed: number;
  /** Set when the pull or the check-in did not complete. */
  error?: string;
}

class PublisherError extends Error {}

/**
 * The publisher's base URL, or null when PUBLISHER_URL is unusable. The bearer
 * key is sent there, so it must be https with no credentials in it; plain http
 * is allowed only for localhost, for tests.
 */
function publisherBaseUrl(): string | null {
  const configured = process.env.PUBLISHER_URL?.trim() || DEFAULT_PUBLISHER_URL;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    return null;
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

function truncate(message: string): string {
  return message.length > ERROR_MESSAGE_MAX
    ? message.slice(0, ERROR_MESSAGE_MAX)
    : message;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    // fetch wraps the real network error in "fetch failed".
    const cause = (err as Error & { cause?: unknown }).cause;
    if (err.message === "fetch failed" && cause instanceof Error) {
      return `fetch failed: ${cause.message}`;
    }
    return err.message;
  }
  return String(err);
}

async function callPublisher(
  url: string,
  apiKey: string,
  init: { method: "GET" } | { method: "POST"; body: string }
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
        ...(init.method === "POST" ? { "content-type": "application/json" } : {}),
      },
      cache: "no-store",
      // A redirect would carry the bearer to another URL, so it is refused.
      redirect: "error",
      signal: AbortSignal.timeout(init.method === "GET" ? GET_TIMEOUT_MS : POST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new PublisherError(`${init.method} ${url} failed: ${errorMessage(err)}`);
  }

  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new PublisherError(`${init.method} ${url} answered HTTP ${response.status}`);
  }
  const text = await readBounded(response);
  if (text === null) {
    throw new PublisherError(`${init.method} ${url} answered with more than ${MAX_RESPONSE_BYTES} bytes`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new PublisherError(`${init.method} ${url} answered with invalid JSON`);
  }
}

/** The body as text, or null once it passes MAX_RESPONSE_BYTES. */
async function readBounded(response: Response): Promise<string | null> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Applies one outbox request. Only POST /api/v1/campaigns is supported. */
async function applyRequest(request: OutboxRequest): Promise<V1Result> {
  if (request.method !== "POST" || request.path !== "/api/v1/campaigns") {
    return { status: 400, data: { success: false, error: "unsupported request" } };
  }
  try {
    return await applyV1CampaignRequest(request.body);
  } catch (err) {
    // The detail stays on the Mac; the publisher only needs to know it failed.
    console.error(`[publisher pull] Campaign request ${request.key} failed:`, errorMessage(err));
    return { status: 500, data: { success: false, error: "internal error" } };
  }
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/** Keeps a result's data under the publisher's per-result limit. */
function boundedData(data: unknown): unknown {
  if (byteLength(data) <= MAX_RESULT_DATA_BYTES) return data;
  const error =
    data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string"
      ? truncate((data as { error: string }).error)
      : "result too large";
  return { success: false, error, truncated: true };
}

/** Every Instagram account and YouTube channel openreply has, connected ones first. */
export async function gatherAccounts(): Promise<AccountReport[]> {
  const [instagram, youtube] = await Promise.all([
    prisma.instagramAccount.findMany({
      select: { instagramId: true, username: true, accessToken: true, tokenExpiresAt: true },
      orderBy: { connectedAt: "asc" },
    }),
    prisma.youTubeChannel.findMany({
      select: { channelId: true, title: true, tokenError: true },
      orderBy: { connectedAt: "asc" },
    }),
  ]);

  const accounts: AccountReport[] = [
    ...instagram.map((account) => ({
      platform: "instagram" as const,
      externalId: account.instagramId,
      connected: isInstagramConnected(account),
      ...(account.username ? { name: account.username } : {}),
    })),
    ...youtube.map((channel) => ({
      platform: "youtube" as const,
      externalId: channel.channelId,
      connected: isYouTubeConnected(channel),
      ...(channel.title ? { name: channel.title } : {}),
    })),
  ];

  // The publisher takes at most 20 accounts per call. If there are more, the
  // connected ones matter most, because those are the ones it can post for.
  const connected = accounts.filter((account) => account.connected);
  const disconnected = accounts.filter((account) => !account.connected);
  if (accounts.length > MAX_ACCOUNTS) {
    console.warn(
      `[publisher pull] ${accounts.length} accounts, but the publisher takes ${MAX_ACCOUNTS}; ${accounts.length - MAX_ACCOUNTS} are left out of the report`
    );
  }
  return [...connected, ...disconnected].slice(0, MAX_ACCOUNTS);
}

/**
 * Splits the results into check-in bodies that each stay under the publisher's
 * limits. There is always at least one body, so an empty outbox still checks in.
 */
function checkInBatches(accounts: AccountReport[], results: OutboxResult[]): OutboxResult[][] {
  const base = byteLength({ accounts, results: [] });
  const batches: OutboxResult[][] = [[]];
  let size = base;
  for (const result of results) {
    const resultSize = byteLength(result) + 1;
    const current = batches[batches.length - 1];
    if (
      current.length > 0 &&
      (current.length >= MAX_RESULTS_PER_POST || size + resultSize > MAX_POST_BODY_BYTES)
    ) {
      batches.push([result]);
      size = base + resultSize;
    } else {
      current.push(result);
      size += resultSize;
    }
  }
  return batches;
}

async function reportUnreachable(baseUrl: string | null, reason: string): Promise<void> {
  if (!(await firstInWindow("ops:publisher-pull-failed", UNREACHABLE_LOG_WINDOW_SECONDS))) {
    return;
  }
  await prisma.operationalEvent
    .create({
      data: {
        source: "SYSTEM",
        level: "WARNING",
        message:
          "Could not exchange campaign requests with the reel publisher (first failure this hour; later ones are not logged)",
        payload: { publisherUrl: baseUrl, reason },
      },
    })
    .catch(() => {});
}

/**
 * Runs one pull: fetch the outbox, apply each request in order, then check in
 * with the results and the current accounts. Never throws for a publisher
 * problem; the summary carries the error instead.
 */
export async function pullPublisherCampaigns(): Promise<PullSummary> {
  const summary: PullSummary = { requests: 0, applied: 0, failed: 0 };

  // Configuration problems are warned about once an hour like an unreachable
  // publisher, so campaigns that silently stop being created show up.
  const apiKey = process.env.OPENREPLY_API_KEY ?? "";
  if (apiKey.length < MIN_KEY_LENGTH) {
    const error = `OPENREPLY_API_KEY is not configured (it needs at least ${MIN_KEY_LENGTH} characters)`;
    await reportUnreachable(null, error);
    return { ...summary, error };
  }

  const baseUrl = publisherBaseUrl();
  if (!baseUrl) {
    const error = "PUBLISHER_URL must be an https URL with no credentials, query or fragment";
    await reportUnreachable(null, error);
    return { ...summary, error };
  }
  const outboxUrl = `${baseUrl}/openreply/outbox`;

  let entries: unknown[];
  try {
    const parsed = outboxSchema.safeParse(
      await callPublisher(outboxUrl, apiKey, { method: "GET" })
    );
    if (!parsed.success) {
      throw new PublisherError(`GET ${outboxUrl} answered with an unexpected shape`);
    }
    entries = parsed.data.requests;
  } catch (err) {
    const reason = errorMessage(err);
    await reportUnreachable(baseUrl, reason);
    return { ...summary, error: reason };
  }
  summary.requests = entries.length;

  // One at a time, in the publisher's order. A key the outbox repeats is applied once.
  const results: OutboxResult[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const parsed = requestSchema.safeParse(entry);
    if (!parsed.success) {
      // Answer a malformed entry with a permanent 400 so the publisher drops
      // it. Without a valid key there is nothing to answer, so it is skipped.
      const key = (entry as { key?: unknown } | null)?.key;
      if (typeof key === "string" && KEY.test(key) && !seen.has(key)) {
        seen.add(key);
        results.push({ key, status: 400, data: { success: false, error: "malformed outbox entry" } });
        summary.failed += 1;
      }
      continue;
    }
    const request = parsed.data;
    if (seen.has(request.key)) continue;
    seen.add(request.key);
    const { status, data } = await applyRequest(request);
    results.push({ key: request.key, status, data: boundedData(data) });
    if (status < 200 || status > 299) summary.failed += 1;
  }

  let accounts: AccountReport[];
  try {
    accounts = await gatherAccounts();
  } catch (err) {
    // No check-in rather than one with an empty account list, which would mark
    // every account disconnected; the results are sent again next pull.
    return { ...summary, error: `could not read accounts: ${errorMessage(err)}` };
  }
  try {
    for (const batch of checkInBatches(accounts, results)) {
      const parsed = checkInResponseSchema.safeParse(
        await callPublisher(outboxUrl, apiKey, {
          method: "POST",
          body: JSON.stringify({ accounts, results: batch }),
        })
      );
      if (!parsed.success) {
        throw new PublisherError(`POST ${outboxUrl} answered with an unexpected shape`);
      }
      summary.applied += parsed.data.applied;
    }
  } catch (err) {
    const reason = errorMessage(err);
    await reportUnreachable(baseUrl, reason);
    return { ...summary, error: reason };
  }

  return summary;
}
