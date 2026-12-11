"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch, checkSession, setSessionHandle, signOut, type SessionState } from "@/lib/client/session";
import { Terminal } from "./Terminal";
import type { InstrumentOption } from "./types";

type Props = {
  initialAuthenticated: boolean;
};

/**
 * Client-side auth gate.
 *
 * The gate lives on the client because a full-page navigation would discard the
 * session handle in cookie-blocked contexts. It re-checks the session with the
 * server (cookie or `x-session-id` header) before rendering the terminal.
 */
export function AuthGate({ initialAuthenticated }: Props) {
  const [state, setState] = useState<SessionState | null>(null);
  const [checking, setChecking] = useState(true);
  const [token, setToken] = useState("");
  const [status, setStatus] = useState<"idle" | "validating" | "error">("idle");
  const [signingOut, setSigningOut] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [instruments, setInstruments] = useState<InstrumentOption[]>([]);

  const refresh = useCallback(async () => {
    setChecking(true);
    try {
      setState(await checkSession());
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const loadInstruments = useCallback(async () => {
    try {
      const res = await apiFetch("/api/instruments");
      if (!res.ok) return;
      const body = (await res.json()) as { ok: boolean; instruments?: InstrumentOption[] };
      if (body.ok && body.instruments) setInstruments(body.instruments);
    } catch {
      // surfaced by the terminal's own diagnostics
    }
  }, []);

  useEffect(() => {
    if (state?.authenticated) void loadInstruments();
  }, [state?.authenticated, loadInstruments]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setStatus("validating");
    setMessage(null);
    try {
      const res = await apiFetch("/api/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessToken: token }),
      });
      const body = (await res.json()) as {
        ok: boolean;
        error?: string;
        sessionId?: string;
        cookieSameSite?: string;
        note?: string;
      };
      if (!body.ok) {
        setStatus("error");
        setMessage(body.error ?? "Token validation failed");
        return;
      }
      // Persist the fallback handle so cookie-blocked contexts still authenticate.
      if (body.sessionId) setSessionHandle(body.sessionId);
      const verified = await checkSession();
      if (verified.authenticated) {
        setStatus("idle");
        setToken("");
        setState(verified);
        setMessage(null);
      } else {
        setStatus("error");
        setMessage(`Token validated by Upstox but the session could not be established. ${verified.hint}`);
      }
    } catch (err) {
      setStatus("error");
      setMessage(err instanceof Error ? err.message : String(err));
    }
  };

  /**
   * Signs out, then verifies server-side that the session is really gone.
   * Without the verification a stale cookie or handle could leave the user
   * looking signed in after they asked to sign out.
   */
  const logout = async () => {
    setSigningOut(true);
    setMessage(null);
    try {
      const result = await signOut();
      setState(null);
      setInstruments([]);
      setToken("");
      setStatus("idle");
      const verified = await checkSession();
      if (verified.authenticated) {
        setMessage(
          "Sign-out did not fully complete — the server still reports an active session. Please retry, or close this tab.",
        );
        setState(verified);
      } else {
        setState(verified);
        setMessage(
          result.warning
            ? `Signed out, with one warning: ${result.warning}`
            : "You are signed out. Enter a new Upstox Analytics Token to start again.",
        );
      }
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setSigningOut(false);
    }
  };

  if (checking && !state) {
    return (
      <main className="grid min-h-screen place-items-center bg-[#070b12] px-6 text-slate-300">
        <p className="text-xs uppercase tracking-widest text-slate-500">Checking Upstox session…</p>
      </main>
    );
  }

  if (state?.authenticated) {
    return (
      <Terminal
        profile={state.profile}
        instruments={instruments}
        sessionHandleActive={Boolean(state.hasToken && !state.hasCookie)}
        sessionSource={state.sessionSource ?? null}
        onLogout={logout}
        signingOut={signingOut}
      />
    );
  }

  return (
    <main className="grid min-h-screen place-items-center bg-[#070b12] px-6 py-12 text-slate-200">
      <section className="w-full max-w-2xl rounded-lg border border-slate-800 bg-[#0a0f1a] p-8">
        <h1 className="text-lg font-bold tracking-[0.3em] text-slate-100">DYNAMIC ENGINE</h1>
        <p className="mt-2 text-xs uppercase tracking-widest text-slate-500">Upstox Analytics Token authentication</p>

        <form onSubmit={submit} className="mt-6 space-y-4">
          <label className="block text-[11px] uppercase tracking-widest text-slate-400" htmlFor="token">
            Upstox Analytics Token
          </label>
          <textarea
            id="token"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            rows={4}
            spellCheck={false}
            placeholder="Paste the Analytics Token generated from the Upstox dashboard"
            className="w-full rounded border border-slate-700 bg-slate-950 p-3 font-mono text-xs text-slate-100 outline-none focus:border-sky-600"
          />
          <button
            type="submit"
            disabled={status === "validating" || token.trim().length === 0}
            className="rounded border border-sky-700 bg-sky-950/50 px-4 py-2 text-xs font-semibold uppercase tracking-widest text-sky-200 hover:bg-sky-900/50 disabled:opacity-40"
          >
            {status === "validating" ? "Validating with Upstox…" : "Validate & start engine"}
          </button>
        </form>

        {message ? (
          <p
            className={`mt-4 text-[11px] ${
              message.startsWith("You are signed out") ? "text-emerald-300" : "text-rose-300"
            }`}
          >
            {message}
          </p>
        ) : null}
        {state && !state.authenticated && state.hasCookie ? (
          <p className="mt-2 text-[11px] text-amber-300">
            A session cookie was present but is no longer valid — it may have been revoked or expired. Enter a fresh token.
          </p>
        ) : null}

        <div className="mt-8 space-y-2 text-[11px] leading-relaxed text-slate-400">
          <p>
            The token is validated against the Upstox market-data LTP endpoint and then stored only on the
            server, AES-256-GCM encrypted. It is never sent to the browser, never placed in storage, URLs or logs. Your
            Upstox password is never requested.
          </p>
          <p>
            This preview is commonly displayed inside a cross-site frame, where browsers block third-party cookies. When
            that happens the app falls back to an opaque, random session handle kept in <code>sessionStorage</code> and
            cleared when the tab closes. That handle is not the Upstox token and grants no direct Upstox access.
          </p>
          <p>
            Analytics Tokens are long-lived (typically one year) and read-only. If validation fails, check that the token is active and has not been revoked.
          </p>
        </div>
      </section>
    </main>
  );
}
