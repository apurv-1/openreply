/**
 * Sign-up is closed: only an email that already has an account may sign in.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const findFirst = vi.fn();
vi.mock("@/lib/db/client", () => ({ prisma: { user: { findFirst } } }));

const { canSignIn } = await import("../lib/auth-gate");

beforeEach(() => {
  findFirst.mockReset();
});

describe("canSignIn", () => {
  it("lets an existing account in, matching the email without case", async () => {
    findFirst.mockResolvedValue({ id: "u1" });
    expect(await canSignIn(" Owner@Example.com ")).toBe(true);
    expect(findFirst).toHaveBeenCalledWith({
      where: { email: { equals: "Owner@Example.com", mode: "insensitive" } },
      select: { id: true },
    });
  });

  it("refuses an email with no account, so none is created", async () => {
    findFirst.mockResolvedValue(null);
    expect(await canSignIn("stranger@example.com")).toBe(false);
  });

  it("refuses a missing or blank email without asking the database", async () => {
    expect(await canSignIn(undefined)).toBe(false);
    expect(await canSignIn("   ")).toBe(false);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
