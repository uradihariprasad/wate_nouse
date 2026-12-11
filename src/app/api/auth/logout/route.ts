import { destroySession } from "@/lib/session";
import { stopScheduler } from "@/lib/engine/scheduler";
import { clearEngineStore } from "@/lib/engine/store";
import { feedStatus } from "@/lib/upstox/feed";

export const dynamic = "force-dynamic";

/**
 * POST/DELETE /api/auth/logout
 *
 * Signs the user out completely:
 *  1. clears the browser session cookie (done first, before anything can fail),
 *  2. revokes the server-side token record,
 *  3. stops the evaluation ticker and the Market Data Feed websocket so no
 *     background job keeps polling Upstox with a revoked token,
 *  4. clears every in-memory instrument buffer, rolling series and cached
 *     output so nothing from the previous session can be shown to the next one.
 *
 * The engine is never left running against an invalidated credential.
 */
async function signOut() {
  stopScheduler();
  clearEngineStore();
  const result = await destroySession();

  return Response.json(
    {
      ok: true,
      revoked: result.revoked,
      warning: result.reason,
      feed: feedStatus(),
      note: "Session cookie cleared, token revoked, engine scheduler and market feed stopped, in-memory engine state discarded.",
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

export async function POST() {
  return signOut();
}

export async function DELETE() {
  return signOut();
}
