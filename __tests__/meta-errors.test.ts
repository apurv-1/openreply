import { afterEach, describe, expect, it, vi } from "vitest";
import { RateLimitError, sendPrivateReply } from "../lib/meta/client";

afterEach(() => vi.unstubAllGlobals());

function refuseWith(code: number) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({ error: { message: "refused", type: "x", code } }, { status: 400 })
    )
  );
  return sendPrivateReply("token", "ig_1", "comment_1", "hi").catch((e) => e);
}

describe("Instagram error codes", () => {
  it.each([4, 17, 613])("treats %i as a rate limit and keeps the code", async (code) => {
    const error = await refuseWith(code);
    expect(error).toBeInstanceOf(RateLimitError);
    expect(error.code).toBe(code);
  });

  // 368 can be about one message, so it must not pause the whole account.
  it("does not treat 368 as a rate limit", async () => {
    const error = await refuseWith(368);
    expect(error).not.toBeInstanceOf(RateLimitError);
    expect(error.code).toBe(368);
  });
});
