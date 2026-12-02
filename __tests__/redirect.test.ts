import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installEdgeCache, removeEdgeCache } from "./helpers/fake-edge-cache";

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    trackedLink: {
      findUnique: vi.fn(),
    },
    linkClick: {
      create: vi.fn(),
    },
  },
}));

vi.mock("@/lib/db/client", () => ({
  prisma: mockPrisma,
}));

import { GET } from "../app/r/[slug]/route";

beforeEach(() => {
  vi.clearAllMocks();
});

describe("tracked link redirect route", () => {
  it("logs a workspace-isolated click and redirects to the destination", async () => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue({
      id: "link_123",
      workspaceId: "workspace_123",
      automationId: "automation_123",
      destinationUrl: "https://example.com/offer",
      automation: {
        instagramAccountId: "instagram_account_123",
      },
    });
    mockPrisma.linkClick.create.mockResolvedValue({});

    const response = await GET(
      new Request("https://manychat-alternative.com/r/abc123", {
        headers: {
          "user-agent": "vitest",
          referer: "https://instagram.com/",
          "x-forwarded-for": "203.0.113.10",
        },
      }) as Parameters<typeof GET>[0],
      { params: Promise.resolve({ slug: "abc123" }) }
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://example.com/offer");
    expect(mockPrisma.trackedLink.findUnique).toHaveBeenCalledWith({
      where: { slug: "abc123" },
      select: expect.any(Object),
    });
    expect(mockPrisma.linkClick.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        workspaceId: "workspace_123",
        automationId: "automation_123",
        instagramAccountId: "instagram_account_123",
        trackedLinkId: "link_123",
        userAgent: "vitest",
        referrer: "https://instagram.com/",
      }),
    });
  });

  it("redirects unknown slugs to the homepage without logging a click", async () => {
    mockPrisma.trackedLink.findUnique.mockResolvedValue(null);

    const response = await GET(
      new Request("https://manychat-alternative.com/r/missing") as Parameters<
        typeof GET
      >[0],
      { params: Promise.resolve({ slug: "missing" }) }
    );

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://manychat-alternative.com/");
    expect(mockPrisma.linkClick.create).not.toHaveBeenCalled();
  });

  describe("click de-duplication at the edge", () => {
    const link = {
      id: "link_123",
      workspaceId: "workspace_123",
      automationId: "automation_123",
      destinationUrl: "https://example.com/offer",
      automation: { instagramAccountId: "instagram_account_123" },
    };

    function click(ip: string, slug = "abc123") {
      return GET(
        new Request(`https://manychat-alternative.com/r/${slug}`, {
          headers: { "cf-connecting-ip": ip },
        }) as Parameters<typeof GET>[0],
        { params: Promise.resolve({ slug }) }
      );
    }

    beforeEach(() => {
      installEdgeCache();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-22T10:01:00Z"));
      mockPrisma.trackedLink.findUnique.mockResolvedValue(link);
      mockPrisma.linkClick.create.mockResolvedValue({});
    });

    afterEach(() => {
      vi.useRealTimers();
      removeEdgeCache();
    });

    it("dedupes by Cloudflare's client IP, not a spoofable x-forwarded-for", async () => {
      for (let i = 0; i < 3; i += 1) {
        await GET(
          new Request("https://manychat-alternative.com/r/abc123", {
            headers: { "cf-connecting-ip": "198.51.100.7", "x-forwarded-for": `10.0.0.${i}` },
          }) as Parameters<typeof GET>[0],
          { params: Promise.resolve({ slug: "abc123" }) }
        );
      }
      expect(mockPrisma.linkClick.create).toHaveBeenCalledTimes(1);
    });

    it("counts one click per visitor and link in 10 minutes, but redirects every time", async () => {
      for (let i = 0; i < 5; i++) {
        const response = await click("203.0.113.10");
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe("https://example.com/offer");
      }
      expect(mockPrisma.linkClick.create).toHaveBeenCalledTimes(1);
    });

    it("counts another visitor and another link separately", async () => {
      await click("203.0.113.10");
      await click("203.0.113.11");
      mockPrisma.trackedLink.findUnique.mockResolvedValue({ ...link, id: "link_456" });
      await click("203.0.113.10", "other");

      expect(mockPrisma.linkClick.create).toHaveBeenCalledTimes(3);
    });

    it("counts the same visitor again in the next window", async () => {
      await click("203.0.113.10");
      vi.setSystemTime(new Date("2026-11-22T10:10:00Z"));
      await click("203.0.113.10");

      expect(mockPrisma.linkClick.create).toHaveBeenCalledTimes(2);
    });

    it("still counts the click when the cache fails", async () => {
      const cache = installEdgeCache();
      cache.match.mockRejectedValue(new Error("cache unavailable"));

      expect((await click("203.0.113.10")).status).toBe(302);
      expect(mockPrisma.linkClick.create).toHaveBeenCalledTimes(1);
    });
  });
});
