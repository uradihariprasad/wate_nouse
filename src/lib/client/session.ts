/**
 * Client-side session handle.
 *
 * This deployment is regularly embedded in a cross-site iframe, where browsers
 * block third-party cookies outright, so an httpOnly cookie alone cannot carry
 * the session. The login endpoint therefore also returns an opaque random
 * session handle, which is held here and attached to every request as
 * `x-session-id`.
 *
 * Security posture (deliberate, documented tradeoff):
 *  - The Upstox ACCESS TOKEN is never sent to the browser. It is stored
 *    AES-256-GCM encrypted on the server only.
 *  - This handle is an opaque random 32-byte value that can only be exchanged
 *    for an already-authenticated session; it grants no direct Upstox access.
 *  - It is kept in sessionStorage (cleared when the tab closes), never in
 *    localStorage, and never placed in a URL.
 */
const KEY = "de.session.handle";
const HEADER = "x-session-id";
const QUERY = "sid";

let inMemory: string | null = null;
/**
 * Which transport actually worked, discovered at runtime. "auto" means the
 * header is tried first with a query-parameter retry; once a channel is proven
 * it is used directly to avoid needless round trips.
 */
let transport: "auto" | "header" | "query" = "auto";

export function setSessionHandle(id: string): void {
  inMemory = id;
  try {
    window.sessionStorage.setItem(KEY, id);
  } catch {
    // sessionStorage unavailable (private mode) — memory-only fallback
  }
}

export function getSessionHandle(): string | null {
  if (inMemory) return inMemory;
  try {
    inMemory = window.sessionStorage.getItem(KEY);
  } catch {
    inMemory = null;
  }
  return inMemory;
}

export function clearSessionHandle(): void {
  inMemory = null;
  try {
    window.sessionStorage.removeItem(KEY);
  } catch {
    // ignore
  }
}

/**
 * Clears the session handle AND the remembered transport.
 *
 * Resetting the transport is essential: a user who signed out and signed back
 * in may be on a different cookie/permission context, so re-using a transport
 * that was proven for the previous session can silently fail.
 */
export function resetSessionClient(): void {
  clearSessionHandle();
  transport = "auto";
}

export type SignOutResult = { ok: boolean; revoked: boolean; warning: string | null };

/** Signs out server-side, then clears every local session artefact. */
export async function signOut(): Promise<SignOutResult> {
  let result: SignOutResult = { ok: false, revoked: false, warning: "Sign-out request failed" };
  try {
    const res = await apiFetch("/api/auth/logout", { method: "POST" });
    if (res.ok) {
      result = (await res.json()) as SignOutResult;
    } else {
      result = { ok: false, revoked: false, warning: `Sign-out request returned HTTP ${res.status}` };
    }
  } catch (err) {
    result = { ok: false, revoked: false, warning: err instanceof Error ? err.message : String(err) };
  } finally {
    // Local artefacts are cleared regardless of the server outcome, so the UI
    // never leaves the user looking signed in after they asked to sign out.
    resetSessionClient();
  }
  return result;
}

function withHandle(path: string, headers: Headers, mode: "header" | "query"): string {
  const id = getSessionHandle();
  if (!id) return path;
  if (mode === "header") {
    headers.set(HEADER, id);
    return path;
  }
  const url = new URL(path, window.location.origin);
  url.searchParams.set(QUERY, id);
  return `${url.pathname}${url.search}`;
}

/**
 * Authenticated fetch.
 *
 * Tries the header transport first, then falls back to the query parameter for
 * proxies that strip non-standard headers. The working transport is remembered.
 */
export async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const doFetch = (mode: "header" | "query") => {
    const headers = new Headers(init.headers ?? {});
    const resolved = withHandle(path, headers, mode);
    return fetch(resolved, { ...init, headers, cache: "no-store" });
  };

  if (transport === "query") return doFetch("query");

  const first = await doFetch("header");
  if (transport === "header" || first.status !== 401) return first;

  const retry = await doFetch("query");
  if (retry.ok) transport = "query";
  return retry;
}

export type SessionState = {
  authenticated: boolean;
  hasCookie: boolean;
  hasToken: boolean;
  profile: { name?: string; userName?: string; userId?: string; broker?: string } | null;
  hint: string;
  sessionSource?: "cookie" | "header" | "query" | null;
  instrumentMaster: { loaded: boolean; rowCount: number; parseMode: string | null };
};

/**
 * Asks the server whether the current session is authenticated.
 *
 * `/api/session` answers 200 with `authenticated:false` when no session
 * reached it, so a transport fallback cannot be triggered by HTTP status
 * alone. When the header transport yields no session and the query transport
 * is untried, it is attempted here and remembered if it succeeds.
 */
export async function checkSession(): Promise<SessionState> {
  const attempt = async (mode: "header" | "query"): Promise<SessionState> => {
    const headers = new Headers();
    const id = getSessionHandle();
    if (id) headers.set(HEADER, id);
    let path = "/api/session";
    if (mode === "query" && id) {
      const url = new URL(path, window.location.origin);
      url.searchParams.set(QUERY, id);
      path = `${url.pathname}${url.search}`;
    }
    const res = await fetch(path, { headers, cache: "no-store" });
    return (await res.json()) as SessionState;
  };

  if (transport === "query") return attempt("query");

  const first = await attempt("header");
  if (first.authenticated) {
    transport = first.sessionSource === "query" ? "query" : "header";
    return first;
  }
  if (first.sessionSource === "header") return first;

  const retry = await attempt("query");
  if (retry.authenticated) transport = "query";
  return retry;
}

/** Streams the engine SSE channel with the session handle attached. */
export function streamEngine(
  symbol: string,
  handlers: { onEvent: (event: string, data: string) => void; onError: (err: unknown) => void },
): { close: () => void } {
  const controller = new AbortController();
  const id = getSessionHandle();
  const headers = new Headers({ Accept: "text/event-stream" });
  if (id) headers.set(HEADER, id);

  // fetch (not EventSource) is required because EventSource cannot attach
  // custom headers, which the cookie-blocked iframe path depends on.
  const open = (mode: "header" | "query") => {
    const requestHeaders = new Headers({ Accept: "text/event-stream" });
    const resolved = withHandle(`/api/engine/${encodeURIComponent(symbol)}/stream`, requestHeaders, mode);
    return fetch(resolved, { headers: requestHeaders, signal: controller.signal, cache: "no-store" });
  };

  const run = async () => {
    try {
      let res = transport === "query" ? await open("query") : await open("header");
      // The stream route refuses unauthenticated requests with 401.
      if (res.status === 401 && transport !== "query") {
        res = await open("query");
        if (res.ok) transport = "query";
      }
      if (!res.ok || !res.body) {
        handlers.onError(new Error(`Stream unavailable (HTTP ${res.status})`));
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split("\n\n");
        buffer = frames.pop() ?? "";
        for (const frame of frames) {
          let event = "message";
          let data = "";
          for (const line of frame.split("\n")) {
            if (line.startsWith("event:")) event = line.slice(6).trim();
            else if (line.startsWith("data:")) data += line.slice(5).trim();
          }
          if (data) handlers.onEvent(event, data);
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) handlers.onError(err);
    }
  };

  void run();
  return { close: () => controller.abort() };
}
