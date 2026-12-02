/**
 * The cron tick's table: which jobs each 15-minute slot queues.
 */

import { describe, it, expect } from "vitest";
import { dueJobs } from "../cloudflare/schedule";

const on = { outboundEnabled: true };
const off = { outboundEnabled: false };

function names(time: string, options = on): string[] {
  return dueJobs(new Date(time), options).map((due) => due.job.name);
}

describe("dueJobs", () => {
  it("queues attach-next-reel on every tick", () => {
    for (const minute of ["00", "15", "30", "45"]) {
      expect(names(`2026-11-22T11:${minute}:00Z`)).toContain("attach-next-reel");
    }
    expect(names("2026-11-22T11:15:00Z")).toEqual(["attach-next-reel"]);
    expect(names("2026-11-22T11:45:00Z")).toEqual(["attach-next-reel"]);
  });

  it("queues the YouTube sweep on the first tick of each hour", () => {
    expect(names("2026-11-22T11:00:00Z")).toEqual(["attach-next-reel", "youtube-sweep"]);
    expect(names("2026-11-22T11:30:00Z")).not.toContain("youtube-sweep");
  });

  it("leaves the YouTube sweep out while outbound writes are off", () => {
    expect(names("2026-11-22T11:00:00Z", off)).toEqual(["attach-next-reel"]);
    // The other jobs still run.
    expect(names("2026-11-22T05:00:00Z", off)).toEqual(["attach-next-reel", "refresh-tokens"]);
    expect(names("2026-11-22T07:00:00Z", off)).toEqual([
      "attach-next-reel",
      "snapshot-followers",
    ]);
  });

  it("refreshes tokens at 05:00 and snapshots followers at 07:00 UTC only", () => {
    expect(names("2026-11-22T05:00:00Z")).toEqual([
      "attach-next-reel",
      "youtube-sweep",
      "refresh-tokens",
    ]);
    expect(names("2026-11-22T07:00:00Z")).toEqual([
      "attach-next-reel",
      "youtube-sweep",
      "snapshot-followers",
    ]);
    expect(names("2026-11-22T05:15:00Z")).toEqual(["attach-next-reel"]);
    expect(names("2026-11-22T07:45:00Z")).toEqual(["attach-next-reel"]);
    for (let hour = 0; hour < 24; hour++) {
      const time = `2026-11-22T${String(hour).padStart(2, "0")}:00:00Z`;
      expect(names(time).includes("refresh-tokens")).toBe(hour === 5);
      expect(names(time).includes("snapshot-followers")).toBe(hour === 7);
    }
  });

  it("maps a late tick to the slot it was scheduled for", () => {
    expect(dueJobs(new Date("2026-11-22T11:15:40Z"), on)).toEqual([
      { id: "attach-next-reel:2026-11-22T11:15:00.000Z", job: { name: "attach-next-reel" } },
    ]);
    // 05:14:59 still belongs to the 05:00 slot.
    expect(names("2026-11-22T05:14:59Z")).toContain("refresh-tokens");
  });

  it("names every job id after its slot, so a repeated tick is a duplicate", () => {
    expect(dueJobs(new Date("2026-11-22T07:00:12Z"), on)).toEqual([
      { id: "attach-next-reel:2026-11-22T07:00:00.000Z", job: { name: "attach-next-reel" } },
      { id: "youtube-sweep:2026-11-22T07:00:00.000Z", job: { name: "youtube-sweep" } },
      { id: "snapshot-followers:2026-11-22T07:00:00.000Z", job: { name: "snapshot-followers" } },
    ]);
    expect(dueJobs(new Date("2026-11-22T07:00:12Z"), on)).toEqual(
      dueJobs(new Date("2026-11-22T07:03:00Z"), on)
    );
  });

  it("does not change the time it was given", () => {
    const time = new Date("2026-11-22T11:15:40Z");
    dueJobs(time, on);
    expect(time.toISOString()).toBe("2026-11-22T11:15:40.000Z");
  });
});
