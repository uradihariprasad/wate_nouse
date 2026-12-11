import { ENGINE_CONFIG } from "@/lib/config";
import { rateScheduler } from "@/lib/upstox/client";
import { ensureFeed, stopFeed, type FeedUpdate } from "@/lib/upstox/feed";
import { runEngine } from "@/lib/engine/engine";
import {
  getInstrumentState,
  pushQuote,
  pushError,
  allInstrumentStates,
  type QuoteObservation,
} from "@/lib/engine/store";
import type { QuoteSnapshot } from "@/lib/upstox/marketData";
import { UpstoxError } from "@/lib/upstox/client";

type SchedulerRuntime = {
  interests: Set<string>;
  ticker: NodeJS.Timeout | null;
  running: Set<string>;
  token: string | null;
  lastRun: Map<string, number>;
  startedAt: number;
  ticks: number;
  lastTickAt: number | null;
  preparing: Set<string>;
};

const globalForScheduler = globalThis as typeof globalThis & { __deScheduler?: SchedulerRuntime };

function rt(): SchedulerRuntime {
  if (!globalForScheduler.__deScheduler) {
    globalForScheduler.__deScheduler = {
      interests: new Set(),
      ticker: null,
      running: new Set(),
      token: null,
      lastRun: new Map(),
      startedAt: Date.now(),
      ticks: 0,
      lastTickAt: null,
      preparing: new Set(),
    };
  }
  return globalForScheduler.__deScheduler;
}

function feedUpdateToObservation(update: FeedUpdate, capturedAt: number): QuoteObservation {
  const quote: QuoteSnapshot = {
    instrumentKey: update.instrumentKey,
    ltp: update.ltp,
    change: update.closePrice !== null && update.ltp !== null ? update.ltp - update.closePrice : null,
    open: update.open,
    high: update.high,
    low: update.low,
    prevClose: update.closePrice,
    volume: update.volume,
    oi: update.oi,
    avgPrice: update.atp,
    lastQty: null,
    bidLevels: update.bidLevels,
    askLevels: update.askLevels,
    totalBidQty: update.tbq ?? (update.bidLevels.length ? update.bidLevels.reduce((s, l) => s + l.qty, 0) : null),
    totalAskQty: update.tsq ?? (update.askLevels.length ? update.askLevels.reduce((s, l) => s + l.qty, 0) : null),
    lastTradeTimestamp: update.ltt ? new Date(update.ltt) : null,
    networkTimestamp: update.feedTimestamp ? new Date(update.feedTimestamp) : update.ltt ? new Date(update.ltt) : null,
    source: "market-data-feed/v3",
    raw: { source: "market-data-feed-v3" },
  };
  const sourceTimestamp = update.ltt ?? update.feedTimestamp ?? capturedAt;
  return { capturedAt, sourceTimestamp, quote };
}

function routeFeedUpdate(update: FeedUpdate) {
  const capturedAt = Date.now();
  for (const state of allInstrumentStates()) {
    if (update.instrumentKey === state.spotKey) {
      pushQuote(state.spotSeries, feedUpdateToObservation(update, capturedAt));
      state.feed.lastMessageAt = capturedAt;
      return;
    }
    if (update.instrumentKey === state.futuresKey) {
      pushQuote(state.futuresSeries, feedUpdateToObservation(update, capturedAt));
      state.feed.lastMessageAt = capturedAt;
      return;
    }
  }
}

function currentSubscriptions(): Array<{ key: string; mode: "ltpc" | "full" }> {
  const out: Array<{ key: string; mode: "ltpc" | "full" }> = [];
  for (const symbol of rt().interests) {
    const state = getInstrumentState(symbol);
    if (!state.spotKey) continue;
    out.push({ key: state.spotKey, mode: "ltpc" });
    if (state.futuresKey) out.push({ key: state.futuresKey, mode: "full" });
  }
  const seen = new Set<string>();
  return out.filter((s) => {
    const k = `${s.key}:${s.mode}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function schedulerStatus() {
  const r = rt();
  return {
    startedAt: new Date(r.startedAt).toISOString(),
    ticks: r.ticks,
    lastTickAt: r.lastTickAt ? new Date(r.lastTickAt).toISOString() : null,
    interestedSymbols: Array.from(r.interests),
    running: Array.from(r.running),
    evaluationIntervalMs: ENGINE_CONFIG.scheduler.evaluationIntervalMs,
    candleRefreshMs: ENGINE_CONFIG.scheduler.candleRefreshMs,
    rateLimit: rateScheduler().status(),
  };
}

/** Marks an instrument as actively watched (visible in the UI / streamed). */
export function registerInterest(symbol: string, token: string): void {
  const r = rt();
  r.token = token;
  r.interests.add(symbol);
  getInstrumentState(symbol);
  void syncFeed(token);
  ensureTicker(token);
}

export function unregisterInterest(symbol: string): void {
  const r = rt();
  r.interests.delete(symbol);
  if (r.interests.size === 0) {
    stopFeed();
  } else if (r.token) {
    void syncFeed(r.token);
  }
}

async function syncFeed(token: string): Promise<void> {
  const subs = currentSubscriptions();
  if (subs.length === 0) return;
  try {
    const feed = await ensureFeed(token, subs, routeFeedUpdate);
    for (const state of allInstrumentStates()) {
      const subscribed = subs.some((s) => s.key === state.spotKey);
      const connected = feed.status === "connected" && subscribed;
      const feedMessageTimestamp = feed.lastMessageAt ? Date.parse(feed.lastMessageAt) : null;
      state.feed = {
        connected,
        lastMessageAt:
          feedMessageTimestamp !== null && Number.isFinite(feedMessageTimestamp)
            ? feedMessageTimestamp
            : state.feed.lastMessageAt,
        mode: connected ? "websocket" : "rest",
        subscriptions: subs.map((s) => `${s.key}:${s.mode}`),
        reconnects: feed.reconnects,
      };
      if (feed.status === "error" || feed.status === "disabled") {
        const reason = `Market Data Feed ${feed.status}: ${feed.reason ?? "no reason supplied"}; REST fallback active`;
        if (state.errors.at(-1) !== reason) pushError(state, reason);
      }
    }
  } catch (err) {
    for (const state of allInstrumentStates()) {
      state.feed.mode = "rest";
      pushError(state, `Feed unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

export function ensureTicker(token: string): void {
  const r = rt();
  r.token = token;
  if (r.ticker) return;
  r.ticker = setInterval(() => {
    void tick(token);
  }, ENGINE_CONFIG.scheduler.evaluationIntervalMs);
  if (typeof r.ticker.unref === "function") r.ticker.unref();
  void tick(token);
}

async function tick(token: string): Promise<void> {
  const r = rt();
  r.ticks += 1;
  r.lastTickAt = Date.now();
  const now = Date.now();
  /**
   * The evaluation cycle runs every 10 seconds in every market condition.
   * Throttling to 60 seconds when the market is closed made the panels appear
   * frozen; closed-market cycles are cheap because each one reuses the cached
   * structural bundle and simply re-validates freshness and state.
   */
  const minInterval = ENGINE_CONFIG.scheduler.evaluationIntervalMs;

  for (const symbol of r.interests) {
    const last = r.lastRun.get(symbol) ?? 0;
    if (now - last < minInterval) continue;
    if (r.running.has(symbol)) continue;
    r.lastRun.set(symbol, now);
    // The rejection MUST be swallowed here. An escaping rejection from a single
    // instrument (for example an expired Upstox token) would otherwise become an
    // unhandled promise rejection and terminate the Node process, taking the
    // whole application down instead of just that instrument.
    evaluateSymbol(symbol, token)
      .catch((err) => {
        const state = getInstrumentState(symbol);
        pushError(state, `Background evaluation failed: ${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        r.running.delete(symbol);
      });
  }
}

/**
 * Single authoritative evaluation per instrument; overlapping jobs are blocked.
 *
 * The in-flight lock is owned exclusively by this function. The previous build
 * had the tick() dispatcher pre-mark the symbol as running, so evaluateSymbol
 * immediately observed its own lock and returned the cached output instead of
 * re-evaluating — every scheduled cycle silently became a no-op and the panels
 * and chart froze on their first frame.
 */
export async function evaluateSymbol(symbol: string, token: string): Promise<ReturnType<typeof runEngine>> {
  const r = rt();
  if (r.running.has(symbol)) {
    const state = getInstrumentState(symbol);
    if (state.lastOutput) return state.lastOutput;
    throw new Error(`An evaluation for ${symbol} is already in progress and no output is available yet`);
  }
  r.running.add(symbol);
  try {
    const output = await runEngine(symbol, token);
    return output;
  } catch (err) {
    const state = getInstrumentState(symbol);
    const message = err instanceof UpstoxError ? `${err.kind}: ${err.detail}` : err instanceof Error ? err.message : String(err);
    pushError(state, `Evaluation failed: ${message}`);
    if (err instanceof UpstoxError && err.kind === "auth") {
      // Token rejected: stop the ticker, keep the last honest output.
      if (r.ticker) {
        clearInterval(r.ticker);
        r.ticker = null;
      }
      stopFeed();
    }
    throw err;
  } finally {
    r.running.delete(symbol);
  }
}

export async function ensurePrepared(symbol: string, token: string): Promise<void> {
  const r = rt();
  if (r.preparing.has(symbol)) return;
  r.preparing.add(symbol);
  try {
    registerInterest(symbol, token);
    await syncFeed(token);
    await evaluateSymbol(symbol, token);
  } catch (err) {
    // Propagated to the caller for explicit reporting, but never allowed to
    // escape as an unhandled background rejection.
    throw err;
  } finally {
    r.preparing.delete(symbol);
  }
}

export function stopScheduler(): void {
  const r = rt();
  if (r.ticker) {
    clearInterval(r.ticker);
    r.ticker = null;
  }
  r.token = null;
  stopFeed();
  r.interests.clear();
  r.running.clear();
  r.preparing.clear();
  r.lastRun.clear();
}
