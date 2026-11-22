/**
 * The three YouTube Data API calls openreply makes, with their quota costs.
 *
 *   channels.list (mine)        1 unit   connect only
 *   commentThreads.list         1 unit   per page of 50
 *   comments.list (replies)     1 unit   per page of 100, only to check for a reply
 *   comments.insert (a reply)  50 units
 */

const API = "https://www.googleapis.com/youtube/v3";
const REQUEST_TIMEOUT_MS = 15_000;

export const LIST_COST = 1;
export const REPLY_COST = 50;

/** A failed YouTube Data API call. `reason` is the first error's reason, such as quotaExceeded. */
export class YouTubeApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason: string | null
  ) {
    super(message);
    this.name = "YouTubeApiError";
  }

  get isQuotaExceeded(): boolean {
    return (
      this.reason === "quotaExceeded" || this.reason === "dailyLimitExceeded"
    );
  }

  /** Google answers a short-term rate limit with 429, or with 403 and one of these reasons. */
  get isRateLimited(): boolean {
    return (
      this.status === 429 ||
      this.reason === "rateLimitExceeded" ||
      this.reason === "userRateLimitExceeded"
    );
  }

  /**
   * True when sending the same request again cannot succeed, such as a deleted
   * comment or comments turned off. Rate limits, auth and server errors are
   * worth retrying.
   */
  get isPermanent(): boolean {
    return (
      this.status >= 400 &&
      this.status < 500 &&
      this.status !== 401 &&
      !this.isRateLimited &&
      !this.isQuotaExceeded
    );
  }
}

type ApiErrorBody = {
  error?: { message?: string; errors?: { reason?: string }[] };
};

async function call<T>(
  accessToken: string,
  path: string,
  init: { method?: string; body?: unknown } = {}
): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = (await response.json().catch(() => ({}))) as T & ApiErrorBody;
  if (!response.ok) {
    const reason = data.error?.errors?.[0]?.reason ?? null;
    throw new YouTubeApiError(
      `YouTube API ${response.status}${reason ? ` ${reason}` : ""}: ${
        data.error?.message ?? response.statusText
      }`,
      response.status,
      reason
    );
  }
  return data;
}

export async function getMyChannel(
  accessToken: string
): Promise<{ id: string; title: string } | null> {
  const data = await call<{
    items?: { id: string; snippet?: { title?: string } }[];
  }>(accessToken, "/channels?part=snippet&mine=true");
  const channel = data.items?.[0];
  if (!channel) return null;
  return { id: channel.id, title: channel.snippet?.title ?? channel.id };
}

export type YouTubeComment = {
  id: string;
  snippet: {
    /** Plain text, because the list asks for textFormat=plainText. */
    textDisplay?: string;
    /** Only returned to the comment's author, so textDisplay is the reliable field. */
    textOriginal?: string;
    authorDisplayName?: string;
    authorChannelId?: { value?: string };
    publishedAt: string;
  };
};

export type YouTubeCommentThread = {
  id: string;
  snippet: { topLevelComment: YouTubeComment; totalReplyCount?: number };
  /** A subset of the replies, up to five. */
  replies?: { comments?: YouTubeComment[] };
};

/** One page of a video's top-level comments, newest first. */
export async function listCommentThreads(
  accessToken: string,
  videoId: string,
  pageToken?: string
): Promise<{ items: YouTubeCommentThread[]; nextPageToken: string | null }> {
  const params = new URLSearchParams({
    part: "snippet,replies",
    videoId,
    order: "time",
    maxResults: "50",
    textFormat: "plainText",
  });
  if (pageToken) params.set("pageToken", pageToken);
  const data = await call<{
    items?: YouTubeCommentThread[];
    nextPageToken?: string;
  }>(accessToken, `/commentThreads?${params.toString()}`);
  return { items: data.items ?? [], nextPageToken: data.nextPageToken ?? null };
}

/** One page of the replies under a top-level comment. */
export async function listReplies(
  accessToken: string,
  parentId: string,
  pageToken?: string
): Promise<{ items: YouTubeComment[]; nextPageToken: string | null }> {
  const params = new URLSearchParams({
    part: "snippet",
    parentId,
    maxResults: "100",
    textFormat: "plainText",
  });
  if (pageToken) params.set("pageToken", pageToken);
  const data = await call<{ items?: YouTubeComment[]; nextPageToken?: string }>(
    accessToken,
    `/comments?${params.toString()}`
  );
  return { items: data.items ?? [], nextPageToken: data.nextPageToken ?? null };
}

/** Posts a public reply under a top-level comment. Returns the reply's id. */
export async function insertReply(
  accessToken: string,
  parentId: string,
  text: string
): Promise<string> {
  const data = await call<{ id: string }>(accessToken, "/comments?part=snippet", {
    method: "POST",
    body: { snippet: { parentId, textOriginal: text } },
  });
  return data.id;
}
