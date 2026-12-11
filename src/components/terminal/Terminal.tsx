"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChartPanel } from "./ChartPanel";
import { BuyerSellerPanel } from "./BuyerSellerPanel";
import { UniverseScanner } from "./UniverseScanner";
import { WatchlistPanel } from "./WatchlistPanel";
import { AlertsPanel, IntelligencePanels, LevelCard, LimitationsPanel, DerivativesDecisionPanel } from "./Panels";
import { fmt, pct, istTimeOf, type BacktestResult, type EngineOutput, type InstrumentOption, type SessionSourceName } from "./types";
import { apiFetch, streamEngine } from "@/lib/client/session";

type Stage = { stage: string; ok: boolean; detail: string; durationMs: number; data?: Record<string, unknown> };
type Diagnostics = { ok: boolean; stages: Stage[]; authenticated: boolean; rest: Record<string, unknown>; parseProbe: { ok: boolean; detail: string }; elapsedMs: number };

type Props = {
  profile: { name?: string; userName?: string; broker?: string } | null;
  instruments: InstrumentOption[];
  sessionHandleActive: boolean;
  sessionSource: SessionSourceName;
  onLogout: () => void | Promise<void>;
  signingOut?: boolean;
};

const REFRESH_MS = 10_000;

export function Terminal({ profile, instruments, sessionHandleActive, sessionSource, onLogout, signingOut = false }: Props) {
  const [symbol, setSymbol] = useState<string>("NIFTY 50");
  const [output, setOutput] = useState<EngineOutput | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(true);
  const [backtest, setBacktest] = useState<BacktestResult | null>(null);
  const [backtestBusy, setBacktestBusy] = useState(false);
  const [backtestNote, setBacktestNote] = useState<string | null>(null);
  const [clock, setClock] = useState<string>("");
  /** Seconds remaining until the next 10-second panel refresh. */
  const [countdown, setCountdown] = useState<number>(10);
  const [highlight, setHighlight] = useState<string[]>([]);
  const [diag, setDiag] = useState<Diagnostics | null>(null);
  const [everLoaded, setEverLoaded] = useState(false);
  const esRef = useRef<{ close: () => void } | null>(null);
  const everLoadedRef = useRef(false);
  const retryRef = useRef<number>(0);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadDiagnostics = useCallback(async (sym: string) => {
    try {
      const res = await apiFetch(`/api/diagnostics?symbol=${encodeURIComponent(sym)}`);
      setDiag((await res.json()) as Diagnostics);
    } catch (err) {
      setDiag(null);
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);



  useEffect(() => {
    const t = setInterval(() => {
      setClock(
        new Date().toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour12: false }) + " IST",
      );
      // Drives the visible 10-second refresh countdown off the engine's own
      // cadence rather than a client-side assumption.
      const next = output?.cadence.nextEvaluationAt;
      if (next) {
        const remaining = Math.max(0, Math.round((new Date(next).getTime() - Date.now()) / 1000));
        setCountdown(remaining);
      }
    }, 1000);
    return () => clearInterval(t);
  }, [output?.cadence.nextEvaluationAt]);

  const connect = useCallback(
    (sym: string) => {
      // Keep the last output on screen across a reconnect so the terminal never
      // blanks out; it is labelled as stale until a fresh frame arrives.
      setConnecting(true);
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      everLoadedRef.current = false;
      setEverLoaded(false);
      const handle = streamEngine(sym, {
        onEvent: (event, data) => {
          if (event === "engine") {
            const parsed = JSON.parse(data) as EngineOutput;
            setOutput(parsed);
            setError(null);
            setConnecting(false);
            setEverLoaded(true);
            retryRef.current = 0;
            setHighlight(
              parsed.selection.slots.map((sl) => sl.levelId).filter((id): id is string => Boolean(id)),
            );
          } else if (event === "heartbeat") {
            setConnecting(false);
          } else if (event === "error") {
            try {
              const parsed = JSON.parse(data) as { message?: string };
              if (parsed.message) setError(parsed.message);
            } catch {
              setError(data);
            }
            setConnecting(true);
          }
        },
        onError: (err) => {
          setError(err instanceof Error ? err.message : String(err));
          setConnecting(true);
          scheduleReconnect(sym);
        },
      });
      esRef.current = handle;
    },
    [],
  );

  /**
   * Exponential backoff reconnect. Without this a dropped SSE connection left
   * the terminal permanently frozen on its last frame.
   */
  const scheduleReconnect = useCallback(
    (sym: string) => {
      if (retryTimerRef.current) return;
      const attempt = Math.min(retryRef.current, 5);
      const delay = Math.min(30_000, 1000 * 2 ** attempt) + Math.random() * 400;
      retryRef.current += 1;
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        connect(sym);
      }, delay);
    },
    [connect],
  );

  useEffect(() => {
    connect(symbol);
    return () => {
      esRef.current?.close();
      esRef.current = null;
      if (retryTimerRef.current) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [symbol, connect]);

  useEffect(() => {
    if (connecting && !output) void loadDiagnostics(symbol);
  }, [connecting, output, symbol, loadDiagnostics]);

  const runBacktest = async () => {
    setBacktestBusy(true);
    setBacktestNote(null);
    try {
      const res = await apiFetch("/api/backtest", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbol, sessions: 8 }),
      });
      const body = (await res.json()) as { ok: boolean; results?: BacktestResult; detail?: string; error?: string };
      if (body.ok && body.results) setBacktest(body.results);
      else setBacktestNote(body.detail ?? body.error ?? "Historical validation failed");
    } catch (err) {
      setBacktestNote(err instanceof Error ? err.message : String(err));
    } finally {
      setBacktestBusy(false);
    }
  };

  const handleLogout = async () => {
    // Close the SSE stream first so no further evaluations are requested with a
    // session that is about to be revoked.
    esRef.current?.close();
    esRef.current = null;
    setConnecting(false);
    await onLogout;
  };

  const slots = useMemo(() => output?.selection.slots ?? [], [output]);

  return (
    <div className="min-h-screen min-w-0 max-w-full overflow-x-hidden bg-[#070b12] text-slate-200">
      <header className="sticky top-0 z-20 border-b border-slate-800 bg-[#070b12]/95 backdrop-blur">
        <div className="flex flex-wrap items-center gap-4 px-4 py-3">
          <div>
            <h1 className="text-sm font-bold tracking-[0.3em] text-slate-100">DYNAMIC ENGINE</h1>
            <p className="text-[10px] uppercase tracking-widest text-slate-500">Price-action-first S/R + options & futures order flow</p>
          </div>

          <select
            value={symbol}
            onChange={(e) => setSymbol(e.target.value)}
            className="max-w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-100"
          >
            {instruments.length === 0 ? <option value={symbol}>{symbol}</option> : null}
            {instruments.map((i) => (
              <option key={i.symbol} value={i.symbol}>
                {i.label}
                {i.hasFutures ? " · FUT" : ""}
                {i.hasOptions ? " · OPT" : ""}
              </option>
            ))}
          </select>

          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span
              className={`rounded border px-2 py-0.5 ${
                output?.marketStatus.isLiveSession ? "border-emerald-700 bg-emerald-950/40 text-emerald-200" : "border-amber-700 bg-amber-950/30 text-amber-200"
              }`}
            >
              {output?.marketStatus.phase ?? "—"} · {output?.dataMode ?? "…"}
            </span>
            <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-slate-300">{clock}</span>
            <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-slate-300">
              coverage {fmt(output?.dataQuality.overallCoverage, 0)}%
            </span>
            <span className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-slate-300">
              feed {output?.api.feed.mode ?? "—"} {output?.api.feed.connected ? "●" : "○"} · REST {output?.api.rateLimit.requestsLastMinute ?? 0}/min
            </span>
            <span
              className="rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-slate-300"
              title="How the browser identifies this session to the server. Cookies are frequently blocked inside an embedded preview frame, in which case an opaque session handle is carried instead. The Upstox token itself never leaves the server."
            >
              session: {sessionHandleActive ? `header/query (${sessionSource ?? "fallback"})` : (sessionSource ?? "cookie")}
            </span>
            {output ? (
              <span
                className={`rounded border px-2 py-0.5 ${
                  connecting ? "border-amber-700 bg-amber-950/30 text-amber-200" : "border-emerald-800 bg-emerald-950/40 text-emerald-200"
                }`}
                title={`Engine evaluation cycle: every ${Math.round(output.cadence.evaluationIntervalMs / 1000)}s. Structural scan: every ${Math.round(output.cadence.structuralScanMs / 60000)}min (last ${istTimeOf(output.cadence.lastStructuralScanAt)}).`}
              >
                {connecting ? "reconnecting" : "live"} · panels {Math.round(output.cadence.evaluationIntervalMs / 1000)}s · next {countdown}s · scan {Math.round(output.cadence.structuralScanMs / 60000)}min
              </span>
            ) : null}
            {connecting ? <span className="text-amber-300">connecting…</span> : null}
          </div>

          <div className="ml-auto flex items-center gap-3 text-[11px] text-slate-400">
            {output ? <span>last update {output.generatedAt.slice(11, 19)}Z</span> : null}
            <span>{profile?.name ?? profile?.userName ?? "Upstox session"}</span>
            <button
              onClick={() => void handleLogout()}
              disabled={signingOut}
              title="Revoke this Upstox session, stop the engine scheduler and market feed, and clear all in-memory engine state"
              className="rounded border border-rose-800 bg-rose-950/40 px-3 py-1 text-slate-100 hover:bg-rose-900/50 disabled:opacity-50"
            >
              {signingOut ? "Signing out…" : "Sign out"}
            </button>
          </div>
        </div>
        {error ? <p className="border-t border-rose-900 bg-rose-950/30 px-4 py-1 text-[11px] text-rose-200">{error}</p> : null}
        {!connecting ? null : (
          <p className="border-t border-amber-900/60 bg-amber-950/20 px-4 py-1 text-[11px] text-amber-200">
            {output
              ? `Stream reconnecting — the frame below is from ${istTimeOf(output.generatedAt)} IST and is stale until a new frame arrives.`
              : "No engine output yet. Run the pipeline diagnostics below to see exactly which Upstox stage is failing — the engine never substitutes simulated values."}
          </p>
        )}
      </header>

      <main className="min-w-0 space-y-4 px-3 py-3 sm:px-4 sm:py-4">
        <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {slots.length === 0 ? (
            <div className="col-span-full rounded-lg border border-slate-800 bg-slate-950/70 p-4 text-[11px] text-slate-400">
              {connecting
                ? "Waiting for the first engine evaluation — the four level slots populate only when qualified price-action levels exist."
                : "No qualified levels yet."}
            </div>
          ) : null}
          {slots.map((slot) =>
            output ? <LevelCard key={slot.role} output={output} slot={slot} /> : null,
          )}
        </section>

        {output ? (
          <><ChartPanel output={output} highlightIds={highlight} /><BuyerSellerPanel output={output} /></>
        ) : (
          <section className="rounded-lg border border-slate-800 bg-[#0a0f1a] p-6 text-sm text-slate-400">
            <p className="font-semibold text-slate-200">
              {connecting ? "Connecting to the engine stream…" : "Waiting for the first engine evaluation…"}
            </p>
            <p className="mt-2 text-[11px] leading-relaxed text-slate-400">
              The first evaluation resolves the instrument master (≈120k contracts), then fetches multi-timeframe
              candles, a batched spot/futures quote and the option chain before anything can be published. This can take
              tens of seconds on a cold start — the engine will not render an empty chart to look busy.
            </p>
            {error ? <p className="mt-3 text-[11px] text-rose-300">Stream error: {error}</p> : null}
            {diag ? (
              <ul className="mt-3 space-y-1 text-[11px]">
                {diag.stages.map((st) => (
                  <li key={st.stage} className="flex gap-2">
                    <span className={st.ok ? "text-emerald-400" : "text-rose-400"}>●</span>
                    <span className="text-slate-300">{st.stage}</span>
                    <span className="text-slate-500">{st.detail}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        )}

        {output ? (
          <section className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-widest text-slate-300">Market snapshot</h3>
            <div className="grid gap-x-6 gap-y-1 text-[11px] sm:grid-cols-3 lg:grid-cols-4">
              <Field label="Spot LTP" value={fmt(output.spot?.ltp)} extra={pct(output.spot?.changePct)} />
              <Field label="Reference price" value={fmt(output.referencePrice?.price)} extra={output.referencePrice?.source ?? ""} />
              <Field label="Open" value={fmt(output.spot?.open)} />
              <Field label="Day high / low" value={`${fmt(output.spot?.dayHigh)} / ${fmt(output.spot?.dayLow)}`} />
              <Field label="Previous close" value={fmt(output.spot?.prevClose)} />
              <Field label="Spot source" value={output.spot?.source ?? "—"} />
              <Field label="Spot quote age" value={output.spot?.sourceTimestamp ? new Date(output.spot.sourceTimestamp).toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour12: false }) : "—"} />
              <Field label="Session (last available)" value={output.marketStatus.lastSessionDate ?? "—"} />
              <Field
                label="Current session candles"
                value={String(output.chart.session.candleCount)}
                extra={output.chart.session.currentSessionCovered ? "" : "(not yet available from Upstox)"}
              />
              <Field
                label="Panels refresh"
                value={`${Math.round(output.cadence.evaluationIntervalMs / 1000)}s`}
                extra={`· next ${istTimeOf(output.cadence.nextEvaluationAt)}`}
              />
              <Field
                label="Structural scan"
                value={`${Math.round(output.cadence.structuralScanMs / 60000)}min`}
                extra={output.cadence.lastStructuralScanAt ? `· last ${istTimeOf(output.cadence.lastStructuralScanAt)}` : ""}
              />
              <Field label="Candle source" value={output.cadence.structuralScanSource ?? "—"} />
              <Field label="Engine module count" value={`${output.moduleStatus.length} modules`} />
            </div>
          </section>
        ) : null}

        <WatchlistPanel activeSymbol={symbol} onSelect={setSymbol} />
        <UniverseScanner />
        {output ? <><IntelligencePanels output={output} /><DerivativesDecisionPanel output={output} /></> : null}

        {output ? <LimitationsPanel output={output} /> : null}

        {output ? (
          <section className="grid gap-3 lg:grid-cols-2">
            <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-widest text-slate-300">Alerts</h3>
              <AlertsPanel output={output} />
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-widest text-slate-300">Engine modules &amp; update cycles</h3>
              <p className="mb-2 text-[10px] text-slate-500">
                Every module below re-runs on a fixed cadence. Scores, strength trend, reaction state and level selection
                refresh every 10 s; the structural swing/zone scan re-runs on the full historical bundle every 10 min.
                Structural coordinates only move when a confirmed swing or zone forms — never on a 10-second tick.
              </p>
              <ul className="space-y-2 text-[11px]">
                {output.modules.map((m) => (
                  <li key={m.module} className="rounded border border-slate-800 p-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                          m.cycle === "10s"
                            ? "bg-emerald-950/60 text-emerald-300"
                            : m.cycle === "10min"
                              ? "bg-sky-950/60 text-sky-300"
                              : "bg-slate-800 text-slate-300"
                        }`}
                      >
                        {m.cycle === "on-evaluation" ? "every 10s" : `every ${m.cycle}`}
                      </span>
                      <span className="font-semibold text-slate-200">{m.module}</span>
                      <span className={m.status === "active" ? "text-emerald-400" : m.status === "degraded" ? "text-amber-400" : "text-rose-400"}>
                        ● {m.status}
                      </span>
                    </div>
                    <p className="mt-1 text-[10px] text-slate-400">contributes: {m.contributes}</p>
                    <p className="text-[10px] text-slate-500">{m.detail}</p>
                  </li>
                ))}
              </ul>
              <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px]">
                <button
                  onClick={runBacktest}
                  disabled={backtestBusy}
                  className="rounded border border-slate-700 px-2 py-1 text-slate-200 hover:bg-slate-900 disabled:opacity-50"
                >
                  {backtestBusy ? "Running historical validation…" : "Run historical validation (Module 17)"}
                </button>
                <span className="text-slate-500">Uses only real candles · walk-forward, no future data</span>
              </div>
              {backtestNote ? <p className="mt-2 text-[11px] text-amber-300">{backtestNote}</p> : null}
              {backtest ? (
                <div className="mt-3 space-y-2 text-[11px] text-slate-300">
                  <p>
                    {backtest.symbol} · {backtest.sessions} sessions · {backtest.observations} candidate observations · window {backtest.fromDate} → {backtest.toDate}
                  </p>
                  <div className="grid grid-cols-2 gap-x-6 gap-y-1 sm:grid-cols-3">
                    <Field label="Rejection rate" value={fmt(backtest.rejectionRate, 1)} extra="%" />
                    <Field label="Breakout rate" value={fmt(backtest.breakoutRate, 1)} extra="%" />
                    <Field label="False rejection rate" value={fmt(backtest.falseRejectionRate, 1)} extra="%" />
                    <Field label="False breakout rate" value={fmt(backtest.falseBreakoutRate, 1)} extra="%" />
                    <Field label="Avg MAE" value={fmt(backtest.avgMae, 3)} />
                    <Field label="Avg MFE" value={fmt(backtest.avgMfe, 3)} />
                    <Field label="Avg time to reaction" value={fmt(backtest.avgTimeToReactionMinutes, 1)} extra="min" />
                    <Field label="Avg survival" value={fmt(backtest.avgSurvivalMinutes, 1)} extra="min" />
                  </div>
                  <ul className="space-y-1 text-[10px] text-slate-400">
                    {backtest.byTimeframe.map((t) => (
                      <li key={t.timeframe}>
                        {t.timeframe}: {t.observations} observations · rejection {fmt(t.rejectionRate, 1)}% · breakout {fmt(t.breakoutRate, 1)}% · false rejection {fmt(t.falseRejectionRate, 1)}%
                      </li>
                    ))}
                  </ul>
                  <p className="text-[10px] text-amber-200/80">{backtest.calibration.reason}</p>
                  <details className="text-[10px] text-slate-400">
                    <summary className="cursor-pointer">Methodology & exclusions</summary>
                    <p className="mt-1">{backtest.methodology}</p>
                    <ul className="mt-1 space-y-1">
                      {backtest.exclusions.map((e) => (
                        <li key={e}>· {e}</li>
                      ))}
                    </ul>
                  </details>
                </div>
              ) : null}
            </div>
          </section>
        ) : null}

        <section className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-widest text-slate-300">Pipeline diagnostics</h3>
            <button
              onClick={() => void loadDiagnostics(symbol)}
              className="rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-900"
            >
              Re-run live pipeline checks
            </button>
          </div>
          {!diag ? (
            <p className="mt-2 text-[11px] text-slate-500">Diagnostics not run yet.</p>
          ) : (
            <div className="mt-2 space-y-1">
            <ul className="space-y-1 text-[11px]">
              {diag.stages.map((st) => (
                <li key={st.stage} className="flex flex-wrap gap-2">
                  <span className={st.ok ? "text-emerald-400" : "text-rose-400"}>●</span>
                  <span className="text-slate-300">{st.stage}</span>
                  <span className="text-slate-500">{st.detail}</span>
                  <span className="text-slate-600">{st.durationMs}ms</span>
                </li>
              ))}
              <li className="flex gap-2">
                <span className={diag.parseProbe.ok ? "text-emerald-400" : "text-rose-400"}>●</span>
                <span className="text-slate-300">instrument_master_parser</span>
                <span className="text-slate-500">{diag.parseProbe.detail}</span>
              </li>
            </ul>
            {everLoaded ? (
              <p className="mt-2 text-[10px] text-slate-500">
                Terminal has rendered at least one engine output this session.
              </p>
            ) : null}
            </div>
          )}
        </section>

        <footer className="pb-8 text-[10px] leading-relaxed text-slate-600">
          DYNAMIC ENGINE publishes only data obtained from Upstox. When a field is not provided by the API it is disclosed as unavailable instead of
          substituted. Strength scores are evidence-weighted and always displayed with data coverage; they are never presented as probabilities.
          Refresh cadence {REFRESH_MS / 1000}s · structural coordinates only change on new confirmed swings, zones, breaks or promotions.
        </footer>
      </main>
    </div>
  );
}

function Field({ label, value, extra }: { label: string; value: string; extra?: string }) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="text-slate-500">{label}</span>
      <span className="font-mono text-slate-100">{value}</span>
      {extra ? <span className="text-slate-500">{extra}</span> : null}
    </div>
  );
}
