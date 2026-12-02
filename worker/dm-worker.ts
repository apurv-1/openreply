import { createDMWorker } from "@/lib/queue/dm-worker";
import { recordWorkerHeartbeat } from "@/lib/ops/worker-health";
import { pollYouTubeCampaigns } from "@/lib/youtube/poller";
import os from "node:os";

const worker = createDMWorker();
const startedAt = new Date().toISOString();
const HEARTBEAT_INTERVAL_MS = 30_000;

console.log("[DM Worker] Started");

async function heartbeat() {
  try {
    await recordWorkerHeartbeat({
      pid: process.pid,
      hostname: os.hostname(),
      startedAt,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Heartbeat failed:", message);
  }
}

void heartbeat();
const heartbeatTimer = setInterval(() => void heartbeat(), HEARTBEAT_INTERVAL_MS);

// Instagram comments arrive only by webhook (app/api/webhook/route.ts). The
// polling sweep that used to back it up was removed on 2 Dec 2026: in its last
// 7 days it matched no comment the webhook had missed.

// YouTube has no comment webhooks, so YouTube reply campaigns are polled, once
// an hour. Each campaign also has its own cadence inside the sweep
// (lib/youtube/poller.ts).
const YOUTUBE_POLL_INTERVAL_MS = Number(
  process.env.YOUTUBE_POLL_INTERVAL_MS ?? 60 * 60_000
);
let youtubeSweepRunning = false;

async function pollYouTube() {
  // A slow sweep must not overlap the next one, or both would reply.
  if (youtubeSweepRunning) return;
  youtubeSweepRunning = true;
  try {
    const summary = await pollYouTubeCampaigns();
    if (summary.replied > 0 || summary.failed > 0 || summary.stopped) {
      console.log("[DM Worker] YouTube sweep:", JSON.stringify(summary));
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] YouTube sweep failed:", message);
  } finally {
    youtubeSweepRunning = false;
  }
}

const youtubeStartTimer = setTimeout(() => void pollYouTube(), 20_000);
const youtubePollTimer = setInterval(
  () => void pollYouTube(),
  YOUTUBE_POLL_INTERVAL_MS
);

async function shutdown(signal: string) {
  console.log(`[DM Worker] ${signal} received, closing worker`);
  clearInterval(heartbeatTimer);
  clearTimeout(youtubeStartTimer);
  clearInterval(youtubePollTimer);
  await worker.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
