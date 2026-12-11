import { getAccessToken, getAuthSession } from "@/lib/session";
import { runHistoricalValidation, backtestCapability } from "@/lib/engine/backtest";
import { resolveUnderlying } from "@/lib/upstox/instruments";
import { UpstoxError } from "@/lib/upstox/client";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** POST /api/backtest — Module 17 historical validation on genuine candles. */
export async function POST(request: Request) {
  const session = await getAuthSession();
  if (!session) {
    return Response.json({ ok: false, error: "Authentication required" }, { status: 401 });
  }
  const token = await getAccessToken();
  if (!token) {
    return Response.json({ ok: false, error: "Authentication required" }, { status: 401 });
  }
  let body: { symbol?: string; sessions?: number } = {};
  try {
    body = (await request.json()) as { symbol?: string; sessions?: number };
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }
  const symbol = body.symbol?.trim();
  if (!symbol) {
    return Response.json({ ok: false, error: "symbol is required" }, { status: 400 });
  }
  const sessions = Math.min(Math.max(body.sessions ?? 8, 3), 20);

  try {
    const underlying = await resolveUnderlying(symbol);
    const results = await runHistoricalValidation({
      symbol,
      token,
      instrumentKey: underlying.spotKey,
      sessions,
    });
    return Response.json({ ok: true, results, capability: backtestCapability() });
  } catch (err) {
    const detail = err instanceof UpstoxError ? `${err.kind}: ${err.detail}` : err instanceof Error ? err.message : String(err);
    return Response.json({ ok: false, error: "Historical validation failed", detail }, { status: 502 });
  }
}

/** GET /api/backtest — documents what can and cannot be validated historically. */
export async function GET() {
  return Response.json({ ok: true, capability: backtestCapability() });
}
