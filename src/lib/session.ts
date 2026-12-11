import { cookies, headers } from "next/headers";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { engineSessions } from "@/db/schema";
import { decryptSecret, encryptSecret, newSessionId } from "@/lib/crypto";
import { UpstoxError, upstoxRequest } from "@/lib/upstox/client";

export const SESSION_COOKIE = "de_session";
/** Fallback session header for contexts where the browser blocks cookies. */
export const SESSION_HEADER = "x-session-id";

export type UpstoxProfile = {
  userName?: string;
  userId?: string;
  name?: string;
  email?: string;
  broker?: string;
  exchanges?: string[];
  products?: string[];
  active?: boolean;
};

type SessionEntry = {
  sessionId: string;
  token: string;
  profile: UpstoxProfile;
  createdAt: number;
};

type Cache = { current: Map<string, SessionEntry> };
const globalForSession = globalThis as typeof globalThis & { __deSessionCache?: Cache };
const cache: Cache = (globalForSession.__deSessionCache ??= { current: new Map() });

export type AuthSession = {
  sessionId: string;
  profile: UpstoxProfile;
  createdAt: Date;
};

/**
 * Resolves the active session id.
 *
 * Primary source is the httpOnly cookie. Secondary source is the
 * `x-session-id` request header, because this deployment is frequently embedded
 * in a cross-site iframe where browsers refuse to store or send cookies
 * entirely (third-party cookie blocking). The header carries only an opaque
 * random session handle — the Upstox access token itself never leaves the
 * server and is stored AES-256-GCM encrypted.
 */
async function resolveSessionId(): Promise<string | null> {
  const jar = await cookies();
  const sid = jar.get(SESSION_COOKIE)?.value;
  if (sid) return sid;
  const h = await headers();
  // x-de-session is injected by middleware from the client header OR the ?sid=
  // query parameter, so this single read covers every transport.
  const bridged = h.get("x-de-session");
  if (bridged && bridged.length >= 20) return bridged;
  const fromHeader = h.get(SESSION_HEADER);
  return fromHeader && fromHeader.length >= 20 ? fromHeader : null;
}

export type SessionSource = "cookie" | "header" | "query" | null;

/** Reports which mechanism actually supplied the session, for honest UI display. */
export async function sessionSource(): Promise<SessionSource> {
  const jar = await cookies();
  if (jar.get(SESSION_COOKIE)?.value) return "cookie";
  const h = await headers();
  if (h.get("x-de-session") && h.get("x-de-session")!.length >= 20) {
    return h.get("x-session-id") ? "header" : "query";
  }
  const fromHeader = h.get(SESSION_HEADER);
  return fromHeader && fromHeader.length >= 20 ? "header" : null;
}

/** True when this request arrived over HTTPS (from the forwarding proxy). */
async function isRequestSecure(): Promise<boolean> {
  const proto = (await headers()).get("x-forwarded-proto") ?? "http";
  return proto.split(",")[0].trim() === "https";
}

/**
 * Resolves the active Upstox access token. The token is decrypted only inside
 * the Node runtime and is never sent to the browser.
 */
export async function getAccessToken(): Promise<string | null> {
  const sid = await resolveSessionId();
  if (!sid) return null;

  const cached = cache.current.get(sid);
  if (cached) return cached.token;

  const rows = await db.select().from(engineSessions).where(eq(engineSessions.id, sid)).limit(1);
  const row = rows[0];
  if (!row || row.revokedAt) return null;
  const token = decryptSecret(row.tokenCipher, row.tokenIv, row.tokenTag);
  cache.current.set(sid, {
    sessionId: sid,
    token,
    profile: (row.profile as UpstoxProfile) ?? {},
    createdAt: row.createdAt.getTime(),
  });
  return token;
}

export async function getAuthSession(): Promise<AuthSession | null> {
  const sid = await resolveSessionId();
  if (!sid) return null;
  const cached = cache.current.get(sid);
  if (cached) {
    return { sessionId: cached.sessionId, profile: cached.profile, createdAt: new Date(cached.createdAt) };
  }
  const rows = await db.select().from(engineSessions).where(eq(engineSessions.id, sid)).limit(1);
  const row = rows[0];
  if (!row || row.revokedAt) return null;
  const token = decryptSecret(row.tokenCipher, row.tokenIv, row.tokenTag);
  const profile = (row.profile as UpstoxProfile) ?? {};
  cache.current.set(sid, { sessionId: sid, token, profile, createdAt: row.createdAt.getTime() });
  return { sessionId: sid, profile, createdAt: row.createdAt };
}

/** Validates the token against the supported user-profile endpoint and stores it. */
export async function createSession(rawToken: string): Promise<{
  ok: true;
  sessionId: string;
  profile: UpstoxProfile;
  cookieSecure: boolean;
  cookieSameSite: "none" | "lax";
}> {
  const token = rawToken.trim();
  // Validate against a market-data endpoint. Analytics Tokens are designed
  // for market data without requiring a registered static IP; profile/account
  // endpoints may have additional static-IP requirements.
  let quote: Record<string, unknown>;
  try {
    quote = await upstoxRequest<Record<string, unknown>>({
      path: "/v3/market-quote/ltp",
      query: { instrument_key: "NSE_INDEX|Nifty 50" },
      token,
      key: `analytics-token-validate:${token.slice(-6)}`,
      retries: 1,
      timeoutMs: 12_000,
    });
    if (!quote || Object.keys(quote).length === 0) {
      throw new UpstoxError({
        kind: "parse",
        message: "Upstox accepted the request but returned no validation quote",
        endpoint: "/v3/market-quote/ltp",
      });
    }
  } catch (err) {
    if (err instanceof UpstoxError) throw err;
    throw new UpstoxError({
      kind: "network",
      message: "Unable to validate Analytics Token against Upstox market data",
      endpoint: "/v3/market-quote/ltp",
    });
  }
  const profile: UpstoxProfile = {
    name: "Upstox Analytics Token",
    broker: "Upstox",
    active: true,
  };

  const sessionId = newSessionId();
  const enc = encryptSecret(token);
  await db.insert(engineSessions).values({
    id: sessionId,
    tokenCipher: enc.cipher,
    tokenIv: enc.iv,
    tokenTag: enc.tag,
    profile: profile as unknown as Record<string, unknown>,
  });
  cache.current.set(sessionId, {
    sessionId,
    token,
    profile,
    createdAt: Date.now(),
  });

  const jar = await cookies();
  const isHttps = await isRequestSecure();
  // Over HTTPS use SameSite=None so an embedded cross-site iframe can still
  // carry the cookie (browsers only honour None together with Secure). Over
  // plain HTTP None is rejected by every browser, so we fall back to Lax.
  jar.set(SESSION_COOKIE, sessionId, {
    httpOnly: true,
    sameSite: isHttps ? "none" : "lax",
    secure: isHttps,
    path: "/",
    maxAge: 60 * 60 * 12,
  });
  // The session handle is additionally returned so the client can attach it as
  // a request header when the browser refuses to persist the cookie at all.
  return { ok: true, sessionId, profile, cookieSecure: isHttps, cookieSameSite: isHttps ? "none" : "lax" };
}

/**
 * Signs the session out.
 *
 * The browser cookie is cleared BEFORE the database write. If the persistence
 * update failed after clearing the cookie, the user would stay signed out but
 * the token would remain valid server-side; the reverse ordering is worse — a
 * database error would leave the cookie intact and make logout appear to do
 * nothing. Revocation is therefore best-effort and always reported honestly.
 */
export async function destroySession(): Promise<{ revoked: boolean; reason: string | null }> {
  const jar = await cookies();
  const sid = (await resolveSessionId()) ?? jar.get(SESSION_COOKIE)?.value ?? null;
  cache.current.delete(sid ?? "");

  // Clear every transport the client may be holding, so no stale cookie or
  // handle can resurrect the session after sign-out.
  jar.set(SESSION_COOKIE, "", { httpOnly: true, sameSite: "lax", path: "/", maxAge: 0 });
  jar.delete(SESSION_COOKIE);

  if (!sid) {
    return { revoked: false, reason: "No active session was found on the server" };
  }

  try {
    await db.update(engineSessions).set({ revokedAt: new Date() }).where(eq(engineSessions.id, sid));
    return { revoked: true, reason: null };
  } catch (err) {
    return {
      revoked: false,
      reason: `Server-side revocation failed (${err instanceof Error ? err.message : String(err)}); the browser session was cleared but the token record may still be marked active until it expires`,
    };
  }
}
