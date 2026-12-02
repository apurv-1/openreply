import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { getWorkerHealth } from "@/lib/ops/worker-health";

// Health must reflect live state, never a cached response.
export const dynamic = "force-dynamic";

type CheckStatus = "ok" | "error";

interface HealthCheck {
  status: CheckStatus;
  detail?: string;
}

async function checkDatabase(): Promise<HealthCheck> {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return { status: "ok" };
  } catch (error) {
    console.error("[health] Database check failed:", error);
    return { status: "error", detail: "Database check failed" };
  }
}

// The endpoint is public. Each check spends a D1 read and a Durable Object
// request, which the free plan caps per day, so one answer serves every
// request to this isolate for this long.
const CACHE_MS = 30_000;
let cached: { at: number; body: unknown; status: number } | null = null;

export async function GET() {
  if (cached && Date.now() - cached.at < CACHE_MS) {
    return NextResponse.json(cached.body, { status: cached.status });
  }
  const [database, worker] = await Promise.all([
    checkDatabase(),
    getWorkerHealth()
      .then((health) => ({ healthy: health.healthy, ageMs: health.ageMs }))
      .catch(() => ({ healthy: false, ageMs: null })),
  ]);

  const healthy = database.status === "ok" && worker.healthy;

  // Public endpoint: only states and ages, no error text or internals.
  const body = { status: healthy ? "ok" : "degraded", checks: { database, worker } };
  const status = healthy ? 200 : 503;
  cached = { at: Date.now(), body, status };
  return NextResponse.json(body, { status });
}
