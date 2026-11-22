/**
 * Connecting a YouTube channel: /api/youtube/connect and /api/youtube/callback.
 */

import { createHash } from "crypto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, redisStore, fakeRedis, mockContext } = vi.hoisted(() => {
  const redisStore = new Map<string, string>();
  return {
    mockPrisma: {
      youTubeChannel: { findUnique: vi.fn(), upsert: vi.fn() },
      operationalEvent: { create: vi.fn() },
    },
    redisStore,
    fakeRedis: {
      set: vi.fn(async (key: string, value: string) => {
        redisStore.set(key, value);
        return "OK";
      }),
      getdel: vi.fn(async (key: string) => {
        const value = redisStore.get(key) ?? null;
        redisStore.delete(key);
        return value;
      }),
    },
    mockContext: vi.fn(),
  };
});

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/queue/client", () => ({ getRedisConnection: () => fakeRedis }));
vi.mock("@/lib/workspace-access", () => ({
  getCurrentWorkspaceContext: mockContext,
  canManageWorkspace: (role: string) => role === "OWNER" || role === "ADMIN",
}));

import { GET as connect } from "../app/api/youtube/connect/route";
import { GET as callback } from "../app/api/youtube/callback/route";
import { decryptToken } from "../lib/meta/oauth";

const BASE = "https://openreply.example.com";
const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  redisStore.clear();
  vi.stubEnv("NEXTAUTH_URL", BASE);
  vi.stubEnv("NEXTAUTH_SECRET", "s".repeat(32));
  vi.stubEnv("ENCRYPTION_KEY", "a".repeat(64));
  vi.stubEnv("GOOGLE_CLIENT_ID", "client-id");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "client-secret");
  vi.stubEnv("GOOGLE_REDIRECT_URI", "http://127.0.0.1:3555/api/youtube/callback");
  mockContext.mockResolvedValue({ workspaceId: "ws_1", role: "OWNER" });
  mockPrisma.youTubeChannel.findUnique.mockResolvedValue(null);
  mockPrisma.youTubeChannel.upsert.mockResolvedValue({});
  mockPrisma.operationalEvent.create.mockResolvedValue({});

  fetchMock.mockImplementation(async (input: string) => {
    if (input.startsWith("https://oauth2.googleapis.com/token")) {
      return Response.json({
        access_token: "at",
        refresh_token: "rt_secret",
        expires_in: 3600,
        scope: "https://www.googleapis.com/auth/youtube.force-ssl",
      });
    }
    if (input.includes("/channels?")) {
      return Response.json({ items: [{ id: "UCmine", snippet: { title: "Apurv" } }] });
    }
    throw new Error(`unexpected fetch ${input}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function startConnect(): Promise<{ state: string; challenge: string }> {
  const res = await connect();
  const location = new URL(res.headers.get("location")!);
  expect(location.origin).toBe("https://accounts.google.com");
  return {
    state: location.searchParams.get("state")!,
    challenge: location.searchParams.get("code_challenge")!,
  };
}

function callbackRequest(query: string): NextRequest {
  return new NextRequest(`http://127.0.0.1:3555/api/youtube/callback?${query}`);
}

describe("GET /api/youtube/connect", () => {
  it("redirects to Google with PKCE, offline access and the loopback redirect", async () => {
    const res = await connect();
    const location = new URL(res.headers.get("location")!);
    expect(location.searchParams.get("redirect_uri")).toBe(
      "http://127.0.0.1:3555/api/youtube/callback"
    );
    expect(location.searchParams.get("code_challenge_method")).toBe("S256");
    expect(location.searchParams.get("access_type")).toBe("offline");
    expect(location.searchParams.get("prompt")).toBe("consent");
    expect(location.searchParams.get("scope")).toBe(
      "https://www.googleapis.com/auth/youtube.force-ssl"
    );

    // The stored verifier hashes to the challenge Google was given.
    const [verifier] = [...redisStore.values()];
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
      location.searchParams.get("code_challenge")
    );
    expect(fakeRedis.set).toHaveBeenCalledWith(expect.any(String), verifier, "EX", 600);
  });

  it("refuses members and reports missing configuration", async () => {
    mockContext.mockResolvedValueOnce({ workspaceId: "ws_1", role: "MEMBER" });
    expect((await connect()).headers.get("location")).toBe(
      `${BASE}/settings?youtube=forbidden`
    );

    vi.stubEnv("GOOGLE_REDIRECT_URI", "");
    expect((await connect()).headers.get("location")).toBe(
      `${BASE}/settings?youtube=misconfigured&missing=GOOGLE_REDIRECT_URI`
    );
  });
});

describe("GET /api/youtube/callback", () => {
  it("stores the channel with an encrypted refresh token, once", async () => {
    const { state } = await startConnect();

    const res = await callback(callbackRequest(`state=${encodeURIComponent(state)}&code=abc`));
    expect(res.headers.get("location")).toBe(`${BASE}/settings?youtube=connected`);

    const tokenCall = fetchMock.mock.calls.find(([u]) => String(u).includes("oauth2"));
    const body = new URLSearchParams(String((tokenCall![1] as RequestInit).body));
    expect(body.get("code_verifier")).toBeTruthy();
    expect(body.get("redirect_uri")).toBe("http://127.0.0.1:3555/api/youtube/callback");

    const { create, update } = mockPrisma.youTubeChannel.upsert.mock.calls[0][0];
    expect(create).toMatchObject({ workspaceId: "ws_1", channelId: "UCmine", title: "Apurv" });
    expect(create.refreshToken).not.toBe("rt_secret");
    expect(decryptToken(create.refreshToken)).toBe("rt_secret");
    expect(update.tokenError).toBeNull();

    // The same state cannot be used twice.
    const replay = await callback(callbackRequest(`state=${encodeURIComponent(state)}&code=abc`));
    expect(replay.headers.get("location")).toBe(`${BASE}/settings?youtube=invalid`);
    expect(mockPrisma.youTubeChannel.upsert).toHaveBeenCalledTimes(1);
  });

  it("refuses a forged state and a denied prompt", async () => {
    const forged = await callback(callbackRequest("state=abc.def&code=abc"));
    expect(forged.headers.get("location")).toBe(`${BASE}/settings?youtube=invalid`);

    const denied = await callback(callbackRequest("error=access_denied"));
    expect(denied.headers.get("location")).toBe(`${BASE}/settings?youtube=denied`);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a channel connected to another workspace", async () => {
    mockPrisma.youTubeChannel.findUnique.mockResolvedValue({ workspaceId: "ws_other" });
    const { state } = await startConnect();
    const res = await callback(callbackRequest(`state=${encodeURIComponent(state)}&code=abc`));
    expect(res.headers.get("location")).toBe(`${BASE}/settings?youtube=already_connected`);
    expect(mockPrisma.youTubeChannel.upsert).not.toHaveBeenCalled();
  });

  it("fails without a refresh token and logs the reason", async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({ access_token: "at", expires_in: 3600 })
    );
    const { state } = await startConnect();
    const res = await callback(callbackRequest(`state=${encodeURIComponent(state)}&code=abc`));
    expect(res.headers.get("location")).toContain(`${BASE}/settings?youtube=failed&reason=`);
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.youTubeChannel.upsert).not.toHaveBeenCalled();
  });
});
