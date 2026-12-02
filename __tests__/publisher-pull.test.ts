/**
 * The publisher puller (lib/publisher/pull.ts) and its cron route.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const { mockPrisma, mockApply, mockFirstInWindow, mockFetch } = vi.hoisted(() => ({
  mockPrisma: {
    instagramAccount: { findMany: vi.fn() },
    youTubeChannel: { findMany: vi.fn() },
    operationalEvent: { create: vi.fn() },
  },
  mockApply: vi.fn(),
  mockFirstInWindow: vi.fn(),
  mockFetch: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ prisma: mockPrisma }));
vi.mock("@/lib/campaigns/v1", () => ({ applyV1CampaignRequest: mockApply }));
vi.mock("@/lib/ops/first-in-window", () => ({ firstInWindow: mockFirstInWindow }));

import { pullPublisherCampaigns } from "../lib/publisher/pull";
import { GET as pullRoute } from "../app/api/cron/pull-campaigns/route";

const API_KEY = "a".repeat(64);
const CRON_SECRET = "c".repeat(40);
const OUTBOX_URL = "https://openreply.clipkit.cloud/publish/openreply/outbox";

const key = (n: number) => n.toString(16).padStart(64, "0");

function campaignRequest(n: number, body: Record<string, unknown> = { postId: `p${n}` }) {
  return { key: key(n), method: "POST", path: "/api/v1/campaigns", body };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Answers the GET with `outbox` and every POST with what the publisher would. */
function publisherServes(outbox: unknown) {
  mockFetch.mockImplementation(async (_url: string, init: RequestInit) => {
    if (init.method === "GET") return json(outbox);
    const sent = JSON.parse(init.body as string) as { results: unknown[] };
    return json({ applied: sent.results.length, pending: 0 });
  });
}

function posts(): { url: string; init: RequestInit; body: { accounts: unknown[]; results: { key: string; status: number; data: unknown }[] } }[] {
  return mockFetch.mock.calls
    .filter(([, init]) => (init as RequestInit).method === "POST")
    .map(([url, init]) => ({
      url: url as string,
      init: init as RequestInit,
      body: JSON.parse((init as RequestInit).body as string),
    }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", mockFetch);
  vi.stubEnv("OPENREPLY_API_KEY", API_KEY);
  vi.stubEnv("PUBLISHER_URL", "");
  vi.stubEnv("CRON_SECRET", CRON_SECRET);
  mockFirstInWindow.mockResolvedValue(true);
  mockPrisma.operationalEvent.create.mockResolvedValue({});
  mockPrisma.instagramAccount.findMany.mockResolvedValue([
    { instagramId: "1784", username: "apurv", accessToken: "enc", tokenExpiresAt: null },
    { instagramId: "1785", username: "old", accessToken: "", tokenExpiresAt: null },
  ]);
  mockPrisma.youTubeChannel.findMany.mockResolvedValue([
    { channelId: "UCgood", title: "Apurv", tokenError: null },
    { channelId: "UCbad", title: "Broken", tokenError: "invalid_grant" },
  ]);
  mockApply.mockImplementation(async (body: { postId: string }) => ({
    status: 201,
    data: { id: `auto_${body.postId}`, created: true, warnings: [] },
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("pullPublisherCampaigns", () => {
  it("calls the default outbox URL with the bearer, and no browser Origin", async () => {
    publisherServes({ requests: [], server_time: "2026-12-02T10:00:00Z" });
    await pullPublisherCampaigns();

    expect(mockFetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of mockFetch.mock.calls) {
      expect(url).toBe(OUTBOX_URL);
      const headers = (init as RequestInit).headers as Record<string, string>;
      expect(headers.authorization).toBe(`Bearer ${API_KEY}`);
      expect(headers.origin).toBeUndefined();
      expect((init as RequestInit).redirect).toBe("error");
      expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal);
    }
    expect(mockFetch.mock.calls.map(([, init]) => (init as RequestInit).method)).toEqual([
      "GET",
      "POST",
    ]);
  });

  it("uses PUBLISHER_URL when set, without a doubled slash", async () => {
    vi.stubEnv("PUBLISHER_URL", "https://example.test/publish/");
    publisherServes({ requests: [], server_time: "x" });
    await pullPublisherCampaigns();
    expect(mockFetch.mock.calls[0][0]).toBe("https://example.test/publish/openreply/outbox");
  });

  it("checks in with every account when the outbox is empty", async () => {
    publisherServes({ requests: [], server_time: "x" });
    const summary = await pullPublisherCampaigns();

    expect(summary).toEqual({ requests: 0, applied: 0, failed: 0 });
    expect(mockApply).not.toHaveBeenCalled();
    const [post] = posts();
    expect(post.body.results).toEqual([]);
    expect(post.body.accounts).toEqual([
      { platform: "instagram", externalId: "1784", connected: true, name: "apurv" },
      { platform: "youtube", externalId: "UCgood", connected: true, name: "Apurv" },
      { platform: "instagram", externalId: "1785", connected: false, name: "old" },
      { platform: "youtube", externalId: "UCbad", connected: false, name: "Broken" },
    ]);
  });

  it("reports an Instagram account with an expired token as disconnected", async () => {
    mockPrisma.instagramAccount.findMany.mockResolvedValue([
      {
        instagramId: "1786",
        username: "expired",
        accessToken: "enc",
        tokenExpiresAt: new Date("2020-01-01T00:00:00Z"),
      },
    ]);
    mockPrisma.youTubeChannel.findMany.mockResolvedValue([]);
    publisherServes({ requests: [], server_time: "x" });
    await pullPublisherCampaigns();
    expect(posts()[0].body.accounts).toEqual([
      { platform: "instagram", externalId: "1786", connected: false, name: "expired" },
    ]);
  });

  it("applies requests one at a time, in order, and reports each result", async () => {
    let running = 0;
    const order: string[] = [];
    mockApply.mockImplementation(async (body: { postId: string }) => {
      running += 1;
      expect(running).toBe(1);
      order.push(body.postId);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return { status: 201, data: { id: `auto_${body.postId}`, created: true, warnings: [] } };
    });
    publisherServes({
      requests: [campaignRequest(1), campaignRequest(2), campaignRequest(3)],
      server_time: "x",
    });

    const summary = await pullPublisherCampaigns();

    expect(order).toEqual(["p1", "p2", "p3"]);
    expect(summary).toEqual({ requests: 3, applied: 3, failed: 0 });
    expect(posts()[0].body.results).toEqual([
      { key: key(1), status: 201, data: { id: "auto_p1", created: true, warnings: [] } },
      { key: key(2), status: 201, data: { id: "auto_p2", created: true, warnings: [] } },
      { key: key(3), status: 201, data: { id: "auto_p3", created: true, warnings: [] } },
    ]);
  });

  it("passes error statuses from the handler through as results", async () => {
    mockApply.mockResolvedValueOnce({ status: 404, data: { error: "Account not connected" } });
    publisherServes({ requests: [campaignRequest(1)], server_time: "x" });
    const summary = await pullPublisherCampaigns();
    expect(summary.failed).toBe(1);
    expect(posts()[0].body.results).toEqual([
      { key: key(1), status: 404, data: { error: "Account not connected" } },
    ]);
  });

  it("answers 400 unsupported for any other method or path", async () => {
    publisherServes({
      requests: [
        { ...campaignRequest(1), method: "DELETE" },
        { ...campaignRequest(2), path: "/api/v1/accounts" },
        campaignRequest(3),
      ],
      server_time: "x",
    });
    const summary = await pullPublisherCampaigns();

    expect(mockApply).toHaveBeenCalledTimes(1);
    expect(summary).toEqual({ requests: 3, applied: 3, failed: 2 });
    const results = posts()[0].body.results;
    expect(results[0]).toEqual({
      key: key(1),
      status: 400,
      data: { success: false, error: "unsupported request" },
    });
    expect(results[1].status).toBe(400);
    expect(results[2].status).toBe(201);
  });

  it("turns a handler that throws into a 500 result and carries on", async () => {
    mockApply
      .mockRejectedValueOnce(new Error("x".repeat(500)))
      .mockResolvedValueOnce({ status: 200, data: { id: "auto_2", created: false, warnings: [] } });
    publisherServes({ requests: [campaignRequest(1), campaignRequest(2)], server_time: "x" });

    const summary = await pullPublisherCampaigns();

    expect(summary).toEqual({ requests: 2, applied: 2, failed: 1 });
    const results = posts()[0].body.results;
    // The detail stays on the Mac; only a fixed message goes to the publisher.
    expect(results[0]).toEqual({
      key: key(1),
      status: 500,
      data: { success: false, error: "internal error" },
    });
    expect(results[1].status).toBe(200);
  });

  it("applies a key the outbox repeats only once", async () => {
    publisherServes({ requests: [campaignRequest(1), campaignRequest(1)], server_time: "x" });
    await pullPublisherCampaigns();
    expect(mockApply).toHaveBeenCalledTimes(1);
    expect(posts()[0].body.results).toHaveLength(1);
  });

  it.each([
    ["a missing body", { key: key(1), method: "POST", path: "/api/v1/campaigns" }],
    ["an array body", { ...campaignRequest(1), body: [] }],
    ["a missing method", { key: key(1), path: "/api/v1/campaigns", body: {} }],
  ])("answers an entry with %s with a 400 and still applies the rest", async (_label, bad) => {
    publisherServes({ requests: [bad, campaignRequest(2)], server_time: "x" });
    const summary = await pullPublisherCampaigns();

    expect(summary.error).toBeUndefined();
    expect(mockApply).toHaveBeenCalledTimes(1);
    expect(posts()[0].body.results).toEqual([
      { key: key(1), status: 400, data: { success: false, error: "malformed outbox entry" } },
      expect.objectContaining({ key: key(2), status: 201 }),
    ]);
  });

  it.each([
    ["a short key", { ...campaignRequest(1), key: "abc" }],
    ["an uppercase key", { ...campaignRequest(1), key: "A".repeat(64) }],
  ])("skips an entry with %s, since it cannot be answered", async (_label, bad) => {
    publisherServes({ requests: [bad, campaignRequest(2)], server_time: "x" });
    await pullPublisherCampaigns();

    expect(mockApply).toHaveBeenCalledTimes(1);
    expect(posts()[0].body.results.map((r) => r.key)).toEqual([key(2)]);
  });

  it.each([
    ["no requests array", { server_time: "x" }],
    ["no server_time", { requests: [] }],
    ["more than 50 requests", { requests: Array.from({ length: 51 }, (_, i) => campaignRequest(i)), server_time: "x" }],
    ["a bare array", []],
  ])("refuses an outbox with %s and applies nothing", async (_label, outbox) => {
    publisherServes(outbox);
    const summary = await pullPublisherCampaigns();

    expect(summary.error).toMatch(/unexpected shape/);
    expect(mockApply).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(0);
  });

  it.each([
    ["plain http", "http://openreply.clipkit.cloud/publish"],
    ["credentials", "https://user:pass@openreply.clipkit.cloud/publish"],
    ["a query", "https://openreply.clipkit.cloud/publish?x=1"],
    ["not a URL", "openreply.clipkit.cloud"],
  ])("refuses a PUBLISHER_URL with %s and sends no key", async (_label, value) => {
    vi.stubEnv("PUBLISHER_URL", value);
    const summary = await pullPublisherCampaigns();
    expect(summary.error).toMatch(/PUBLISHER_URL must be an https URL/);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(1);
  });

  it("refuses an outbox response larger than 1 MB", async () => {
    mockFetch.mockImplementation(async () =>
      new Response("x".repeat(1024 * 1024 + 1), { status: 200 })
    );
    const summary = await pullPublisherCampaigns();
    expect(summary.error).toMatch(/more than 1048576 bytes/);
    expect(mockApply).not.toHaveBeenCalled();
  });

  it("refuses a response whose Content-Length is over 1 MB without reading it", async () => {
    mockFetch.mockImplementation(async () =>
      new Response("{}", { status: 200, headers: { "content-length": String(2 * 1024 * 1024) } })
    );
    const summary = await pullPublisherCampaigns();
    expect(summary.error).toMatch(/more than 1048576 bytes/);
  });

  it("gives the check-in a longer timeout than the outbox read", async () => {
    const timeouts = vi.spyOn(AbortSignal, "timeout");
    publisherServes({ requests: [], server_time: "x" });
    await pullPublisherCampaigns();
    expect(timeouts.mock.calls.map(([ms]) => ms)).toEqual([15_000, 60_000]);
    timeouts.mockRestore();
  });

  it("refuses to run with a missing or short OPENREPLY_API_KEY", async () => {
    for (const value of ["", "s".repeat(31)]) {
      vi.stubEnv("OPENREPLY_API_KEY", value);
      const summary = await pullPublisherCampaigns();
      expect(summary.error).toMatch(/OPENREPLY_API_KEY is not configured/);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("does not throw when the publisher is unreachable, and logs once per hour", async () => {
    mockFetch.mockRejectedValue(new TypeError("fetch failed", { cause: new Error("ENOTFOUND") }));
    mockFirstInWindow.mockResolvedValueOnce(true).mockResolvedValue(false);

    const first = await pullPublisherCampaigns();
    const second = await pullPublisherCampaigns();

    expect(first.error).toMatch(/fetch failed: ENOTFOUND/);
    expect(second.error).toBeDefined();
    expect(mockFirstInWindow).toHaveBeenCalledWith("ops:publisher-pull-failed", 3600);
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.operationalEvent.create.mock.calls[0][0].data).toMatchObject({
      source: "SYSTEM",
      level: "WARNING",
    });
    expect(mockApply).not.toHaveBeenCalled();
  });

  it("treats a non-200 answer as a failure and never logs the key", async () => {
    mockFetch.mockResolvedValue(json({ error: "Unauthorized" }, 401));
    const summary = await pullPublisherCampaigns();
    expect(summary.error).toMatch(/HTTP 401/);
    const logged = JSON.stringify(mockPrisma.operationalEvent.create.mock.calls);
    expect(logged).not.toContain(API_KEY);
  });

  it("reports a failed check-in after applying, so the next run retries", async () => {
    mockFetch.mockImplementation(async (_url: string, init: RequestInit) =>
      init.method === "GET"
        ? json({ requests: [campaignRequest(1)], server_time: "x" })
        : json({ error: "boom" }, 500)
    );
    const summary = await pullPublisherCampaigns();
    expect(mockApply).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ requests: 1, applied: 0, failed: 0 });
    expect(summary.error).toMatch(/HTTP 500/);
    expect(mockPrisma.operationalEvent.create).toHaveBeenCalledTimes(1);
  });

  it("keeps each result under 16 KB", async () => {
    mockApply.mockResolvedValueOnce({
      status: 400,
      data: { error: "Invalid input", issues: [{ path: "x", message: "y".repeat(20_000) }] },
    });
    publisherServes({ requests: [campaignRequest(1)], server_time: "x" });
    await pullPublisherCampaigns();
    expect(posts()[0].body.results[0]).toEqual({
      key: key(1),
      status: 400,
      data: { success: false, error: "Invalid input", truncated: true },
    });
  });

  it("sends at most 20 accounts, connected ones first", async () => {
    mockPrisma.instagramAccount.findMany.mockResolvedValue(
      Array.from({ length: 25 }, (_, i) => ({
        instagramId: `ig${i}`,
        username: `u${i}`,
        accessToken: i < 5 ? "" : "enc",
        tokenExpiresAt: null,
      }))
    );
    mockPrisma.youTubeChannel.findMany.mockResolvedValue([]);
    publisherServes({ requests: [], server_time: "x" });
    await pullPublisherCampaigns();
    const accounts = posts()[0].body.accounts as { connected: boolean }[];
    expect(accounts).toHaveLength(20);
    expect(accounts.every((a) => a.connected)).toBe(true);
  });

  it("splits large result sets so each check-in stays within the publisher's limits", async () => {
    const big = "z".repeat(15_000);
    mockApply.mockImplementation(async (body: { postId: string }) => ({
      status: 400,
      data: { error: "Invalid input", note: big, postId: body.postId },
    }));
    publisherServes({
      requests: Array.from({ length: 50 }, (_, i) => campaignRequest(i)),
      server_time: "x",
    });

    const summary = await pullPublisherCampaigns();

    const sent = posts();
    expect(sent.length).toBeGreaterThan(1);
    for (const post of sent) {
      expect(Buffer.byteLength(post.init.body as string)).toBeLessThanOrEqual(256 * 1024);
      expect(post.body.results.length).toBeLessThanOrEqual(100);
    }
    expect(sent.flatMap((post) => post.body.results)).toHaveLength(50);
    expect(summary.applied).toBe(50);
  });
});

describe("GET /api/cron/pull-campaigns", () => {
  function cronRequest(headers: Record<string, string>): NextRequest {
    return new NextRequest("http://web:3000/api/cron/pull-campaigns", { headers });
  }

  it("refuses tunnel traffic with 404 even with the right bearer", async () => {
    const res = await pullRoute(
      cronRequest({ authorization: `Bearer ${CRON_SECRET}`, "cf-ray": "abc" })
    );
    expect(res.status).toBe(404);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("refuses a wrong bearer with 401, including the publisher key", async () => {
    for (const authorization of ["Bearer nope", `Bearer ${API_KEY}`]) {
      const res = await pullRoute(cronRequest({ authorization }));
      expect(res.status).toBe(401);
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("runs the pull and returns the summary", async () => {
    publisherServes({ requests: [campaignRequest(1)], server_time: "x" });
    const res = await pullRoute(cronRequest({ authorization: `Bearer ${CRON_SECRET}` }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: { requests: 1, applied: 1, failed: 0 },
    });
  });

  it("answers 502 when the publisher cannot be reached, so the cron log shows a failure", async () => {
    mockFetch.mockRejectedValue(new TypeError("fetch failed"));
    const res = await pullRoute(cronRequest({ authorization: `Bearer ${CRON_SECRET}` }));
    expect(res.status).toBe(502);
    expect((await res.json()).success).toBe(false);
  });
});
