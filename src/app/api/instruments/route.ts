import { getAuthSession } from "@/lib/session";
import { listTradableInstruments, instrumentMasterStatus } from "@/lib/upstox/instruments";
import { UpstoxError } from "@/lib/upstox/client";

export const dynamic = "force-dynamic";

/** GET /api/instruments — universe resolved from the live instrument master. */
export async function GET() {
  const session = await getAuthSession();
  if (!session) {
    return Response.json({ ok: false, error: "Authentication required" }, { status: 401 });
  }
  try {
    const instruments = await listTradableInstruments();
    return Response.json({
      ok: true,
      instruments,
      instrumentMaster: instrumentMasterStatus(),
      note: "Only instruments actually listed in the Upstox instrument master are returned.",
    });
  } catch (err) {
    const detail = err instanceof UpstoxError ? err.detail : err instanceof Error ? err.message : String(err);
    return Response.json({ ok: false, error: "Instrument master unavailable", detail }, { status: 502 });
  }
}
