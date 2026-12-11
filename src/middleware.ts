import { NextResponse, type NextRequest } from "next/server";

/**
 * Session transport bridge.
 *
 * This app can be loaded inside a cross-site frame (the preview is embedded by
 * the platform), where browsers block third-party cookies outright. To stay
 * authenticated in that situation the client may carry an opaque session
 * handle either as an `x-session-id` request header or as a `?sid=` query
 * parameter.
 *
 * Route handlers cannot read the query string through `headers()`, so this
 * middleware lifts every candidate transport into a single internal request
 * header, `x-de-session`, which the session resolver reads.
 *
 * Security: the value moved here is an opaque, random, single-session handle
 * that only unlocks an already-established server session. The Upstox access
 * token is stored AES-256-GCM server-side and is never present in any cookie,
 * header, query string, log or browser payload.
 */
export const SESSION_COOKIE = "de_session";
export const INTERNAL_SESSION_HEADER = "x-de-session";

export function middleware(request: NextRequest) {
  const candidates = [
    request.headers.get("x-session-id"),
    request.nextUrl.searchParams.get("sid"),
  ];
  const handle = candidates.find((c) => typeof c === "string" && c.length >= 20) ?? null;

  const requestHeaders = new Headers(request.headers);
  if (handle) requestHeaders.set(INTERNAL_SESSION_HEADER, handle);

  // Keep the cookie transport working when the browser allows cookies.
  const cookie = request.cookies.get(SESSION_COOKIE)?.value;
  if (cookie && !handle) requestHeaders.set(INTERNAL_SESSION_HEADER, cookie);

  return NextResponse.next({ request: { headers: requestHeaders } });
}

export const config = {
  matcher: ["/api/:path*"],
};
