import type { Alert, Level } from "@/lib/engine/core";
import type { BasisPoint, OiSnapshot } from "@/lib/engine/derivatives";
import type { ResolvedUnderlying, ResolvedFutures } from "@/lib/upstox/instruments";
import type { TimeframeBundle, QuoteSnapshot, Candle } from "@/lib/upstox/marketData";
import type { EngineOutput } from "@/lib/engine/engine";

export type QuoteObservation = { capturedAt: number; sourceTimestamp: number | null; quote: QuoteSnapshot };

export type LevelRuntime = {
  level: Level;
  history: Array<{ at: string; score: number; coverage: number }>;
  firstSeenAt: string;
  lastUpdatedAt: string;
  trendBasis: string;
};

export type InstrumentState = {
  symbol: string;
  resolved: { underlying: ResolvedUnderlying; futures: ResolvedFutures | null; resolvedAt: number } | null;
  futuresResolutionReason: string | null;
  futuresResolutionCounts: { foRows: number; futRows: number; underlyingMatches: number; notExpired: number } | null;
  futuresResolutionAttempted: boolean | null;
  futuresLotSize: number | null;
  spotKey: string | null;
  futuresKey: string | null;
  futuresTradingsymbol: string | null;
  futuresExpiry: string | null;
  optionExpiry: string | null;
  optionExpiryKind: string | null;
  isIndex: boolean;
  lotSize: number | null;
  candles: TimeframeBundle | null;
  futuresCandles: Candle[];
  controlHistory: Array<{ time:number; buyer:number; seller:number; control:number }>;
  candlesFetchedAt: number | null;
  /** Last full structural scan (Module 1 regeneration). Separate from the 10s evaluation cycle. */
  lastStructuralScanAt: number | null;
  /** Human-readable description of what produced the current candle bundle. */
  structuralScanSource: string | null;
  spotSeries: QuoteObservation[];
  futuresSeries: QuoteObservation[];
  basisPoints: BasisPoint[];
  oiSnapshots: OiSnapshot[];
  chainCapturedAt: number | null;
  chainExpiry: string | null;
  chainRowCount: number;
  chainSourceTimestamp: number | null;
  levels: Map<string, LevelRuntime>;
  alerts: Alert[];
  lastOutput: EngineOutput | null;
  lastEvalAt: number | null;
  evaluating: boolean;
  errors: string[];
  limitations: Array<{ code: string; detail: string }>;
  dataMode: "LIVE" | "HISTORICAL" | "UNAVAILABLE";
  tradingSession: string | null;
  feed: {
    connected: boolean;
    lastMessageAt: number | null;
    mode: "rest" | "websocket";
    subscriptions: string[];
    reconnects: number;
  };
};

type Store = { current: Map<string, InstrumentState> };
const globalForStore = globalThis as typeof globalThis & { __deEngineStore?: Store };
const store: Store = (globalForStore.__deEngineStore ??= { current: new Map() });

const QUOTE_BUFFER = 600;
const OI_BUFFER = 20_000;

export function getInstrumentState(symbol: string): InstrumentState {
  let s = store.current.get(symbol);
  if (!s) {
    s = {
      symbol,
      resolved: null,
      futuresResolutionReason: null,
      futuresResolutionCounts: null,
      futuresResolutionAttempted: null,
      futuresLotSize: null,
      spotKey: null,
      futuresKey: null,
      futuresTradingsymbol: null,
      futuresExpiry: null,
      optionExpiry: null,
      optionExpiryKind: null,
      isIndex: false,
      lotSize: null,
      candles: null,
      futuresCandles: [],
      controlHistory: [],
      candlesFetchedAt: null,
      lastStructuralScanAt: null,
      structuralScanSource: null,
      spotSeries: [],
      futuresSeries: [],
      basisPoints: [],
      oiSnapshots: [],
      chainCapturedAt: null,
      chainExpiry: null,
      chainRowCount: 0,
      chainSourceTimestamp: null,
      levels: new Map(),
      alerts: [],
      lastOutput: null,
      lastEvalAt: null,
      evaluating: false,
      errors: [],
      limitations: [],
      dataMode: "UNAVAILABLE",
      tradingSession: null,
      feed: { connected: false, lastMessageAt: null, mode: "rest", subscriptions: [], reconnects: 0 },
    };
    store.current.set(symbol, s);
  }
  return s;
}

/**
 * Discards every in-memory instrument buffer, rolling series, cached level and
 * cached output. Called on sign-out so a subsequent login can never be shown
 * engine state derived from the previous session's credentials.
 */
export function clearEngineStore(): void {
  for (const state of store.current.values()) {
    state.spotSeries = [];
    state.futuresSeries = [];
    state.basisPoints = [];
    state.oiSnapshots = [];
    state.levels.clear();
    state.alerts = [];
    state.lastOutput = null;
    state.candles = null;
    state.futuresCandles = [];
    state.controlHistory = [];
    state.candlesFetchedAt = null;
    state.spotKey = null;
    state.futuresKey = null;
    state.futuresTradingsymbol = null;
    state.futuresExpiry = null;
    state.optionExpiry = null;
    state.optionExpiryKind = null;
    state.chainCapturedAt = null;
    state.chainRowCount = 0;
    state.errors = [];
    state.limitations = [];
    state.dataMode = "UNAVAILABLE";
    state.resolved = null;
    state.feed = { connected: false, lastMessageAt: null, mode: "rest", subscriptions: [], reconnects: 0 };
  }
  store.current.clear();
}

export function allInstrumentStates(): InstrumentState[] {
  return Array.from(store.current.values());
}

export function activeSymbols(): string[] {
  return allInstrumentStates().filter((s) => s.spotKey !== null).map((s) => s.symbol);
}

export function pushQuote(buffer: QuoteObservation[], obs: QuoteObservation): void {
  buffer.push(obs);
  if (buffer.length > QUOTE_BUFFER) buffer.splice(0, buffer.length - QUOTE_BUFFER);
}

export function pushOiSnapshots(buffer: OiSnapshot[], snaps: OiSnapshot[]): number {
  buffer.push(...snaps);
  if (buffer.length > OI_BUFFER) buffer.splice(0, buffer.length - OI_BUFFER);
  return snaps.length;
}

export function pushError(state: InstrumentState, message: string): void {
  state.errors = [message, ...state.errors].slice(0, 25);
}

export function recordAlert(state: InstrumentState, alert: Alert): boolean {
  const exists = state.alerts.some((a) => a.dedupeKey === alert.dedupeKey);
  if (exists) return false;
  state.alerts = [alert, ...state.alerts].slice(0, 100);
  return true;
}

export function clearAlertsForSession(state: InstrumentState, session: string): void {
  state.alerts = state.alerts.filter((a) => !a.id.startsWith(session));
}

export function engineStoreStats() {
  const states = allInstrumentStates();
  return {
    instruments: states.map((s) => ({
      symbol: s.symbol,
      dataMode: s.dataMode,
      levels: s.levels.size,
      spotObservations: s.spotSeries.length,
      futuresObservations: s.futuresSeries.length,
      oiSnapshots: s.oiSnapshots.length,
      lastEvalAt: s.lastEvalAt ? new Date(s.lastEvalAt).toISOString() : null,
      evaluating: s.evaluating,
      errors: s.errors.length,
    })),
  };
}
