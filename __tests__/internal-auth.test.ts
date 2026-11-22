/**
 * Internal route guards: the cron routes and /api/v1.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  authorizeCron,
  authorizeInternalApi,
  bearerMatches,
  cameThroughTunnel,
} from "../lib/internal-auth";

const CRON_SECRET = "cron-secret-for-tests-0123456789abcdef";
const API_KEY = "k".repeat(32);

function request(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://web:3000/api/cron/refresh-tokens", {
    headers,
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("bearerMatches", () => {
  it("accepts the exact bearer", () => {
    expect(bearerMatches(`Bearer ${CRON_SECRET}`, CRON_SECRET)).toBe(true);
  });

  it("refuses a wrong, missing or differently sized bearer", () => {
    expect(bearerMatches("Bearer wrong", CRON_SECRET)).toBe(false);
    expect(bearerMatches(null, CRON_SECRET)).toBe(false);
    expect(bearerMatches(`Bearer ${CRON_SECRET}x`, CRON_SECRET)).toBe(false);
  });

  it("refuses everything when the secret is empty", () => {
    expect(bearerMatches("Bearer ", "")).toBe(false);
  });
});

describe("cameThroughTunnel", () => {
  it("is true when either Cloudflare header is present", () => {
    expect(cameThroughTunnel(request({ "cf-ray": "x" }))).toBe(true);
    expect(cameThroughTunnel(request({ "cf-connecting-ip": "1.2.3.4" }))).toBe(
      true
    );
  });

  it("is false for a direct request", () => {
    expect(cameThroughTunnel(request())).toBe(false);
  });
});

describe("authorizeCron", () => {
  it("refuses Bearer undefined with 503 when CRON_SECRET is unset", async () => {
    vi.stubEnv("CRON_SECRET", "");
    vi.stubEnv("NEXTAUTH_SECRET", "session-secret");
    const denied = authorizeCron(
      request({ authorization: "Bearer undefined" })
    );
    expect(denied?.status).toBe(503);
    expect(await denied?.json()).toEqual({
      success: false,
      error: "CRON_SECRET is not configured (it needs at least 32 characters)",
    });
  });

  it("refuses every request with 503 when CRON_SECRET is too short", () => {
    vi.stubEnv("CRON_SECRET", "x");
    expect(authorizeCron(request({ authorization: "Bearer x" }))?.status).toBe(503);
  });

  it("no longer accepts NEXTAUTH_SECRET as the bearer", () => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    vi.stubEnv("NEXTAUTH_SECRET", "session-secret");
    const denied = authorizeCron(
      request({ authorization: "Bearer session-secret" })
    );
    expect(denied?.status).toBe(401);
  });

  it("returns 401 for a wrong bearer", () => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    expect(authorizeCron(request({ authorization: "Bearer nope" }))?.status).toBe(
      401
    );
  });

  it("allows the right bearer", () => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    expect(
      authorizeCron(request({ authorization: `Bearer ${CRON_SECRET}` }))
    ).toBeNull();
  });

  it("returns 404 for tunnel traffic even with the right bearer", () => {
    vi.stubEnv("CRON_SECRET", CRON_SECRET);
    for (const header of ["cf-ray", "cf-connecting-ip"]) {
      const denied = authorizeCron(
        request({ authorization: `Bearer ${CRON_SECRET}`, [header]: "x" })
      );
      expect(denied?.status).toBe(404);
    }
  });
});

describe("authorizeInternalApi", () => {
  it("returns 503 when OPENREPLY_API_KEY is unset or shorter than 32 characters", () => {
    vi.stubEnv("OPENREPLY_API_KEY", "");
    expect(
      authorizeInternalApi(request({ authorization: "Bearer undefined" }))?.status
    ).toBe(503);

    vi.stubEnv("OPENREPLY_API_KEY", "short-key");
    expect(
      authorizeInternalApi(request({ authorization: "Bearer short-key" }))?.status
    ).toBe(503);
  });

  it("returns 401 for a wrong bearer and allows the right one", () => {
    vi.stubEnv("OPENREPLY_API_KEY", API_KEY);
    expect(
      authorizeInternalApi(request({ authorization: "Bearer nope" }))?.status
    ).toBe(401);
    expect(
      authorizeInternalApi(request({ authorization: `Bearer ${API_KEY}` }))
    ).toBeNull();
  });

  it("returns 404 for tunnel traffic even with the right bearer", () => {
    vi.stubEnv("OPENREPLY_API_KEY", API_KEY);
    expect(
      authorizeInternalApi(
        request({ authorization: `Bearer ${API_KEY}`, "cf-ray": "x" })
      )?.status
    ).toBe(404);
  });
});
