import { createSession, destroySession, getAuthSession } from "@/lib/session";
import { UpstoxError } from "@/lib/upstox/client";
import { schedulerStatus, stopScheduler } from "@/lib/engine/scheduler";
import { apiLedger } from "@/lib/upstox/client";
import { instrumentMasterStatus } from "@/lib/upstox/instruments";
import { feedStatus } from "@/lib/upstox/feed";
import { clearEngineStore } from "@/lib/engine/store";

export const dynamic = "force-dynamic";

/** GET /api/auth — session status (never returns the token). */
export async function GET() {
  const session = await getAuthSession();
  return Response.json({
    authenticated: Boolean(session),
    profile: session?.profile ?? null,
    createdAt: session?.createdAt ? new Date(session.createdAt).toISOString() : null,
    engine: {
      scheduler: schedulerStatus(),
      api: apiLedger().counts,
      rateLimit: apiLedger().last429At,
      instrumentMaster: instrumentMasterStatus(),
      feed: feedStatus(),
    },
  });
}

/** POST /api/auth — validates the manually supplied Upstox Analytics Token. */
export async function POST(request: Request) {
  let body: { accessToken?: string } = {};
  try {
    body = (await request.json()) as { accessToken?: string };
  } catch {
    return Response.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }
  const token = body.accessToken?.trim();
  if (!token) {
    return Response.json({ ok: false, error: "accessToken is required" }, { status: 400 });
  }
  if (token.length < 20) {
    return Response.json(
      { ok: false, error: "The supplied token does not look like a valid Upstox access token" },
      { status: 400 },
    );
  }
  try {
    const result = await createSession(token);
    return Response.json({
      ok: true,
      profile: result.profile,
      /**
       * Opaque session handle returned for contexts where the browser blocks
       * third-party cookies (embedded preview frames). This is NOT the Upstox
       * access token — the token stays server-side, encrypted.
       */
      sessionId: result.sessionId,
      cookieSameSite: result.cookieSameSite,
      cookieSecure: result.cookieSecure,
      note: "Analytics Token validated against the Upstox market-data API and stored server-side (AES-256-GCM). It is never exposed to the browser.",
    });
  } catch (err) {
    if (err instanceof UpstoxError) {
      return Response.json(
        {
          ok: false,
          error:
            err.kind === "auth"
              ? "Upstox rejected this access token (401/403). Generate a fresh token from the Upstox dashboard."
              : `Token validation failed: ${err.detail}`,
          kind: err.kind,
        },
        { status: err.kind === "auth" ? 401 : 502 },
      );
    }
    return Response.json({ ok: false, error: "Token validation failed" }, { status: 500 });
  }
}

/** DELETE /api/auth — logout + token invalidation. */
export async function DELETE() {
  stopScheduler();
  clearEngineStore();
  const result = await destroySession();
  return Response.json({ ok: true, ...result });
}
