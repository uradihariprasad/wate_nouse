import { getAuthSession } from "@/lib/session";
import { evaluateSymbol, ensurePrepared, schedulerStatus } from "@/lib/engine/scheduler";
import { getInstrumentState } from "@/lib/engine/store";
import { UpstoxError } from "@/lib/upstox/client";

export const dynamic = "force-dynamic";

/**
 * GET /api/engine/[symbol]
 * Returns the authoritative engine output for the instrument. On the first call
 * the instrument is prepared (instrument resolution + candle collection) and an
 * evaluation is run synchronously; later calls reuse the in-memory authority.
 */
export async function GET(request: Request, ctx: { params: Promise<{ symbol: string }> }) {
  const session = await getAuthSession();
  if (!session) {
    return Response.json({ ok: false, error: "Authentication required" }, { status: 401 });
  }
  const { symbol } = await ctx.params;
  const decoded = decodeURIComponent(symbol);
  const token = await getAccessTokenOr500();
  if (!token) {
    return Response.json({ ok: false, error: "Authentication required" }, { status: 401 });
  }

  const state = getInstrumentState(decoded);
  try {
    if (!state.lastOutput) {
      await ensurePrepared(decoded, token);
    } else {
      await evaluateSymbol(decoded, token);
    }
  } catch (err) {
    const detail = err instanceof UpstoxError ? `${err.kind}: ${err.detail}` : err instanceof Error ? err.message : String(err);
    if (err instanceof UpstoxError && err.kind === "auth") {
      return Response.json({ ok: false, error: "Upstox rejected the access token", detail }, { status: 401 });
    }
    return Response.json(
      {
        ok: false,
        error: "Engine evaluation failed",
        detail,
        lastKnownOutput: state.lastOutput,
      },
      { status: 502 },
    );
  }

  const fresh = getInstrumentState(decoded);
  return Response.json({
    ok: true,
    symbol: decoded,
    output: fresh.lastOutput,
    scheduler: schedulerStatus(),
  });
}

async function getAccessTokenOr500(): Promise<string | null> {
  const { getAccessToken } = await import("@/lib/session");
  return getAccessToken();
}
