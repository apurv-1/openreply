/**
 * sendOnce: at most one send per key, against an in-memory Coordinator.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { fakeCoordinator, resetCoordinators } from "./helpers/fake-coordinator";

vi.mock("@/lib/cloudflare/env", async () =>
  (await import("./helpers/fake-coordinator")).fakeEnvModule()
);

import { sendOnce } from "../lib/queue/send-once";
import { MetaApiError } from "../lib/meta/client";

const WEEK = 7 * 24 * 60 * 60 * 1000;

beforeEach(() => {
  resetCoordinators();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-22T10:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("sendOnce", () => {
  it("sends the first time, writing the marker before the send", async () => {
    const markers = fakeCoordinator("sends:ig_1");
    const send = vi.fn(async () => {
      // The marker is already there while the send runs.
      expect(await markers.get("reveal:job_1")).not.toBeNull();
      return { id: "msg_1" };
    });

    expect(await sendOnce("ig_1", "reveal:job_1", send)).toEqual({
      sent: true,
      value: { id: "msg_1" },
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(markers.putIfAbsent).toHaveBeenCalledWith(
      "reveal:job_1",
      "2026-11-22T10:00:00.000Z",
      WEEK
    );
  });

  it("does not send again while a marker from an earlier run exists", async () => {
    const send = vi.fn(async () => "ok");
    await sendOnce("ig_1", "reveal:job_1", send);

    expect(await sendOnce("ig_1", "reveal:job_1", send)).toEqual({ sent: false });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps keys and accounts apart", async () => {
    const send = vi.fn(async () => "ok");
    await sendOnce("ig_1", "reveal:job_1", send);

    expect((await sendOnce("ig_1", "reveal:job_2", send)).sent).toBe(true);
    expect((await sendOnce("ig_2", "reveal:job_1", send)).sent).toBe(true);
  });

  it("removes the marker when Instagram refuses, so a retry may send", async () => {
    const refused = new MetaApiError(100, undefined, "trace", "Invalid parameter");
    const send = vi.fn().mockRejectedValueOnce(refused).mockResolvedValue("ok");

    await expect(sendOnce("ig_1", "public-reply:a:c", send)).rejects.toBe(refused);
    expect(await fakeCoordinator("sends:ig_1").get("public-reply:a:c")).toBeNull();

    expect(await sendOnce("ig_1", "public-reply:a:c", send)).toEqual({
      sent: true,
      value: "ok",
    });
  });

  it("keeps the marker after a network error, since the send may have gone out", async () => {
    const send = vi.fn().mockRejectedValueOnce(new TypeError("fetch failed"));

    await expect(sendOnce("ig_1", "public-reply:a:c", send)).rejects.toThrow("fetch failed");
    expect(await fakeCoordinator("sends:ig_1").get("public-reply:a:c")).not.toBeNull();

    expect(await sendOnce("ig_1", "public-reply:a:c", send)).toEqual({ sent: false });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("still throws Instagram's error when the marker cannot be removed", async () => {
    fakeCoordinator("sends:ig_1").delete.mockRejectedValueOnce(new Error("DO reset"));
    const refused = new MetaApiError(10, undefined, undefined, "no permission");

    await expect(
      sendOnce("ig_1", "k", () => Promise.reject(refused))
    ).rejects.toBe(refused);
  });

  it("lets the key be used again after a week", async () => {
    const send = vi.fn(async () => "ok");
    await sendOnce("ig_1", "k", send);
    vi.setSystemTime(Date.now() + WEEK);

    expect((await sendOnce("ig_1", "k", send)).sent).toBe(true);
  });
});
