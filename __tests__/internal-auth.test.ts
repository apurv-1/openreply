/**
 * Internal route guards: /api/v1 and the internal-call marker.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { authorizeInternalApi, bearerMatches } from "../lib/internal-auth";
import {
  INTERNAL_HEADER,
  INTERNAL_TOKEN_SYMBOL,
  isInternalPath,
} from "../lib/cloudflare/internal";

const SECRET = "cron-secret-for-tests-0123456789abcdef";
const API_KEY = "k".repeat(32);
const WORKER_TOKEN = "t".repeat(40);

const globals = globalThis as Record<symbol, unknown>;

function request(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest("http://openreply.internal/api/v1/campaigns", {
    headers,
  });
}

function internal(headers: Record<string, string> = {}): NextRequest {
  return request({ [INTERNAL_HEADER]: WORKER_TOKEN, ...headers });
}

beforeEach(() => {
  globals[INTERNAL_TOKEN_SYMBOL] = WORKER_TOKEN;
});

afterEach(() => {
  vi.unstubAllEnvs();
  delete globals[INTERNAL_TOKEN_SYMBOL];
});

describe("bearerMatches", () => {
  it("accepts the exact bearer", () => {
    expect(bearerMatches(`Bearer ${SECRET}`, SECRET)).toBe(true);
  });

  it("refuses a wrong, missing or differently sized bearer", () => {
    expect(bearerMatches("Bearer wrong", SECRET)).toBe(false);
    expect(bearerMatches(null, SECRET)).toBe(false);
    expect(bearerMatches(`Bearer ${SECRET}x`, SECRET)).toBe(false);
  });

  it("refuses everything when the secret is empty", () => {
    expect(bearerMatches("Bearer ", "")).toBe(false);
  });
});

describe("isInternalPath", () => {
  it("matches /api/v1 and /api/internal and their subpaths, ignoring case", () => {
    for (const path of ["/api/v1", "/api/v1/x", "/API/V1/x", "/api/internal/jobs"]) {
      expect(isInternalPath(path)).toBe(true);
    }
  });

  it("matches only whole path segments", () => {
    for (const path of ["/api/v10", "/api/webhook", "/api/v1x", "/"]) {
      expect(isInternalPath(path)).toBe(false);
    }
  });
});

describe("authorizeInternalApi", () => {
  it("returns 404 without the internal header, even with the right bearer", () => {
    vi.stubEnv("OPENREPLY_API_KEY", API_KEY);
    expect(
      authorizeInternalApi(request({ authorization: `Bearer ${API_KEY}` }))?.status
    ).toBe(404);
  });

  it("returns 404 for a wrong internal token", () => {
    vi.stubEnv("OPENREPLY_API_KEY", API_KEY);
    expect(
      authorizeInternalApi(
        request({
          [INTERNAL_HEADER]: "x".repeat(40),
          authorization: `Bearer ${API_KEY}`,
        })
      )?.status
    ).toBe(404);
    expect(
      authorizeInternalApi(
        request({ [INTERNAL_HEADER]: "short", authorization: `Bearer ${API_KEY}` })
      )?.status
    ).toBe(404);
  });

  it("returns 404 when the Worker has not set a token", () => {
    vi.stubEnv("OPENREPLY_API_KEY", API_KEY);
    delete globals[INTERNAL_TOKEN_SYMBOL];
    expect(
      authorizeInternalApi(internal({ authorization: `Bearer ${API_KEY}` }))?.status
    ).toBe(404);
  });

  it("returns 404 when the Worker's token is shorter than 32 characters", () => {
    vi.stubEnv("OPENREPLY_API_KEY", API_KEY);
    globals[INTERNAL_TOKEN_SYMBOL] = "short-token";
    expect(
      authorizeInternalApi(
        request({ [INTERNAL_HEADER]: "short-token", authorization: `Bearer ${API_KEY}` })
      )?.status
    ).toBe(404);
  });

  it("returns 503 when OPENREPLY_API_KEY is unset or shorter than 32 characters", () => {
    vi.stubEnv("OPENREPLY_API_KEY", "");
    expect(
      authorizeInternalApi(internal({ authorization: "Bearer undefined" }))?.status
    ).toBe(503);

    vi.stubEnv("OPENREPLY_API_KEY", "short-key");
    expect(
      authorizeInternalApi(internal({ authorization: "Bearer short-key" }))?.status
    ).toBe(503);
  });

  it("returns 401 for a wrong bearer and allows the right one", () => {
    vi.stubEnv("OPENREPLY_API_KEY", API_KEY);
    expect(
      authorizeInternalApi(internal({ authorization: "Bearer nope" }))?.status
    ).toBe(401);
    expect(
      authorizeInternalApi(internal({ authorization: `Bearer ${API_KEY}` }))
    ).toBeNull();
  });
});
