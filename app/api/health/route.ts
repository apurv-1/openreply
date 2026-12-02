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

export async function GET() {
  const [database, worker] = await Promise.all([
    checkDatabase(),
    getWorkerHealth()
      .then((health) => ({ healthy: health.healthy, ageMs: health.ageMs }))
      .catch(() => ({ healthy: false, ageMs: null })),
  ]);

  const healthy = database.status === "ok" && worker.healthy;

  // Public endpoint: only states and ages, no error text or internals.
  return NextResponse.json(
    { status: healthy ? "ok" : "degraded", checks: { database, worker } },
    { status: healthy ? 200 : 503 }
  );
}
