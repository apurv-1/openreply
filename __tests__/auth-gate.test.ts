/**
 * Sign-up is closed: only an email that already has an account may sign in.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const queryRaw = vi.fn();
vi.mock("@/lib/db/client", () => ({ prisma: { $queryRaw: queryRaw } }));

const { canSignIn } = await import("../lib/auth-gate");

beforeEach(() => {
  queryRaw.mockReset();
});

describe("canSignIn", () => {
  it("lets an existing account in, matching the email without case", async () => {
    queryRaw.mockResolvedValue([{ id: "u1" }]);
    expect(await canSignIn(" Owner@Example.com ")).toBe(true);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = queryRaw.mock.calls[0];
    expect(values).toEqual(["Owner@Example.com"]);
    expect((strings as string[]).join("?")).toMatch(/COLLATE NOCASE/);
  });

  it("refuses an email with no account, so none is created", async () => {
    queryRaw.mockResolvedValue([]);
    expect(await canSignIn("stranger@example.com")).toBe(false);
  });

  it("refuses a missing or blank email without asking the database", async () => {
    expect(await canSignIn(undefined)).toBe(false);
    expect(await canSignIn("   ")).toBe(false);
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
