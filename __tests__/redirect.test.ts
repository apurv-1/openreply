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

    it("counts two IPv6 addresses in one /64 as one visitor", async () => {
      await click("2001:db8:1:2::1");
      await click("2001:db8:1:2:aaaa:bbbb:cccc:dddd");
      await click("2001:db8:1:2:0:0:0:9");

      expect(mockPrisma.linkClick.create).toHaveBeenCalledTimes(1);
      // The stored hash is the /64's, not the host's.
      const { hashClickIp } = await import("../lib/tracking/server");
      expect(mockPrisma.linkClick.create.mock.calls[0][0].data.ipHash).toBe(
        hashClickIp("2001:db8:1:2::/64")
      );
    });

    it("counts different /64s separately", async () => {
      await click("2001:db8:1:2::1");
      await click("2001:db8:1:3::1");
      await click("2001:db8::1");

      expect(mockPrisma.linkClick.create).toHaveBeenCalledTimes(3);
    });

    it("counts IPv4 addresses one by one, as before", async () => {
      await click("203.0.113.10");
      await click("203.0.113.11");

      const { hashClickIp } = await import("../lib/tracking/server");
      expect(mockPrisma.linkClick.create.mock.calls.map(([a]) => a.data.ipHash)).toEqual([
        hashClickIp("203.0.113.10"),
        hashClickIp("203.0.113.11"),
      ]);
    });

    // Known bug, see the test report: when "::" stands for zero groups inside
    // the first four, the groups after it are dropped instead of shifted, so
    // 2001:0:0:1::/64 and 2001:0:0:2::/64 both become 2001:0:0:0::/64.
    it("keeps /64s apart when :: hides zero groups inside the prefix", async () => {
      await click("2001::1:2:3:4:5");
      await click("2001::2:2:3:4:5");

      expect(mockPrisma.linkClick.create).toHaveBeenCalledTimes(2);
    });

    it("caps the stored user agent and referrer", async () => {
      await GET(
        new Request("https://manychat-alternative.com/r/abc123", {
          headers: {
            "cf-connecting-ip": "203.0.113.10",
            "user-agent": "u".repeat(1000),
            referer: `https://example.com/${"r".repeat(1000)}`,
          },
        }) as Parameters<typeof GET>[0],
        { params: Promise.resolve({ slug: "abc123" }) }
      );

      const { data } = mockPrisma.linkClick.create.mock.calls[0][0];
      expect(data.userAgent).toBe("u".repeat(256));
      expect(data.referrer).toHaveLength(512);
      expect(data.referrer.startsWith("https://example.com/rrr")).toBe(true);
    });

    it("stores null when the headers are absent", async () => {
      await click("203.0.113.10");
      const { data } = mockPrisma.linkClick.create.mock.calls[0][0];
      expect(data.userAgent).toBeNull();
      expect(data.referrer).toBeNull();
    });

    it("still counts the click when the cache fails", async () => {
      const cache = installEdgeCache();
      cache.match.mockRejectedValue(new Error("cache unavailable"));

      expect((await click("203.0.113.10")).status).toBe(302);
      expect(mockPrisma.linkClick.create).toHaveBeenCalledTimes(1);
    });
  });
});
