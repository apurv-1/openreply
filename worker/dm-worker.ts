import { createDMWorker } from "@/lib/queue/dm-worker";
import { recordWorkerHeartbeat } from "@/lib/ops/worker-health";
import { reconcileComments } from "@/lib/polling/comment-reconciler";
import { pollYouTubeCampaigns } from "@/lib/youtube/poller";
import os from "node:os";

const worker = createDMWorker();
const startedAt = new Date().toISOString();
const HEARTBEAT_INTERVAL_MS = 30_000;
// Polling safety net for comments that webhooks miss. Runs in the worker because
// it must fire every few minutes and Vercel's free crons only run once a day.
const POLL_INTERVAL_MS = Number(
  process.env.COMMENT_POLL_INTERVAL_MS ?? 5 * 60_000
);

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

async function poll() {
  try {
    await reconcileComments();
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[DM Worker] Comment reconciliation failed:", message);
  }
}

// Kick off one sweep shortly after boot, then on a fixed interval.
setTimeout(() => void poll(), 10_000);
const pollTimer = setInterval(() => void poll(), POLL_INTERVAL_MS);

// YouTube has no comment webhooks, so YouTube reply campaigns are polled. Each
// campaign has its own cadence inside the sweep (lib/youtube/poller.ts); this
// interval is only how often the sweep looks.
const YOUTUBE_POLL_INTERVAL_MS = Number(
  process.env.YOUTUBE_POLL_INTERVAL_MS ?? 5 * 60_000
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
  clearInterval(pollTimer);
  clearTimeout(youtubeStartTimer);
  clearInterval(youtubePollTimer);
  await worker.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
