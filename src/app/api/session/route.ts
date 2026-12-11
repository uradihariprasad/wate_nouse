import { getAccessToken, getAuthSession, sessionSource } from "@/lib/session";
import { instrumentMasterStatus } from "@/lib/upstox/instruments";
import { schedulerStatus } from "@/lib/engine/scheduler";
import { apiLedger } from "@/lib/upstox/client";

export const dynamic = "force-dynamic";

/**
 * GET /api/session
 * Lets the login screen verify that the session cookie was actually stored by
 * the browser. A Secure cookie set over plain HTTP is dropped silently, which
 * otherwise looks like "login worked but the app never loads".
 */
export async function GET() {
  const session = await getAuthSession();
  const token = await getAccessToken();
  const source = await sessionSource();
  return Response.json(
    {
      authenticated: Boolean(session && token),
      hasCookie: source === "cookie",
      hasToken: Boolean(token),
      sessionSource: source,
      profile: session?.profile ?? null,
      createdAt: session?.createdAt ? new Date(session.createdAt).toISOString() : null,
      instrumentMaster: instrumentMasterStatus(),
      engine: { scheduler: schedulerStatus(), apiCounts: apiLedger().counts },
      hint: session
        ? source === "header"
          ? "Authenticated via the session header (cookies are blocked in this frame). The Upstox token stays server-side."
          : "Authenticated via the session cookie."
        : "No session reached the server. Enter your Upstox access token again.",
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
