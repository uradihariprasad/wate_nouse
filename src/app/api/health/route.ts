import { sql } from "drizzle-orm";
import { db } from "@/db";
import { apiLedger, rateScheduler } from "@/lib/upstox/client";
import { instrumentMasterStatus } from "@/lib/upstox/instruments";
import { feedStatus } from "@/lib/upstox/feed";
import { schedulerStatus } from "@/lib/engine/scheduler";
import { engineStoreStats } from "@/lib/engine/store";

export const dynamic = "force-dynamic";

/** GET /api/health — database, data-pipeline and engine health. */
export async function GET() {
  let database = false;
  try {
    await db.execute(sql`select 1`);
    database = true;
  } catch {
    database = false;
  }

  const body = {
    ok: database,
    service: "DYNAMIC ENGINE",
    time: new Date().toISOString(),
    database,
    engine: {
      scheduler: schedulerStatus(),
      instruments: engineStoreStats().instruments,
      rateLimit: rateScheduler().status(),
      apiCounts: apiLedger().counts,
      instrumentMaster: instrumentMasterStatus(),
      feed: feedStatus(),
    },
  };

  return Response.json(body, { status: database ? 200 : 500 });
}
