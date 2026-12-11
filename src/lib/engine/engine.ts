import { ENGINE_CONFIG } from "@/lib/config";
import { istDateString, istParts, isMarketOpen, formatIst, marketPhase } from "@/lib/time";
import {
  rateScheduler,
  apiLedger,
  UpstoxError,
  type RateLimitStatus,
  type ApiCounts,
} from "@/lib/upstox/client";
import {
  resolveUnderlying,
  resolveFuturesWithReason,
  resolveExpiries,
  instrumentMasterStatus,
  type ResolvedUnderlying,
  type ResolvedFutures,
  type ExpiryList,
} from "@/lib/upstox/instruments";
import {
  fetchTimeframeBundle,
  fetchHistoricalCandles,
  fetchIntradayCandles,
  fetchQuotes,
  fetchOptionChain,
  resample,
  toCandles,
  type Candle,
  type QuoteSnapshot,
} from "@/lib/upstox/marketData";

/** Merges two candle series on timestamp, preferring the newer value. */
function mergeCandles(base: Candle[], fresh: Candle[]): Candle[] {
  const map = new Map<number, Candle>();
  for (const c of base) map.set(c.time, c);
  for (const c of fresh) map.set(c.time, c);
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}
import {
  atr,
  round,
  safeDiv,
  validateCandles,
  type Alert,
  type Candle as EngineCandle,
  type DataQualityReport,
  type Level,
  type LevelKind,
  type Limitation,
  type Timeframe,
} from "@/lib/engine/core";
import {
  bounceEfficiency,
  buildStructuralAnchors,
  computeRelevancePct,
  generateCandidates,
  type Candidate,
} from "@/lib/engine/priceAction";
import {
  buildVolumeProfile,
  computeRelativeVolume,
  buildDataQuality,
  detectAbsorption,
  type VolumeProfile,
} from "@/lib/engine/analytics";
import {
  CLASSIFICATION_LABEL,
  OI_INTERPRETATION_LABEL,
  classifyOi,
  computeBasis,
  computeOiMetrics,
  computePremiumResidual,
  orderBookImbalance,
  type LevelOptionsBehaviour,
  type OiMetric,
  type OiSnapshot,
} from "@/lib/engine/derivatives";
import {
  detectBreakAndSweep,
  evaluateReaction,
  evaluateTrend,
  scoreLevel,
  selectLevels,
  type BreakSweepResult,
  type ReactionEvaluation,
} from "@/lib/engine/scoring";
import {
  getInstrumentState,
  pushQuote,
  pushOiSnapshots,
  recordAlert,
  pushError,
  type InstrumentState,
  type QuoteObservation,
} from "@/lib/engine/store";
import { persistEngineOutput, persistOiSnapshots } from "@/lib/engine/persist";
import { buildBuyerSellerControl } from "@/lib/engine/buyerSellerControl";
import { buildTimestampMappedSpotProfile } from "@/lib/engine/futuresSpotProfile";
import { classifyOptionPositions, classifyFuturesPosition, computeStrikeScores, buildTradeCandidate, type StrikeIntelligence, type FuturesIntelligence, type TradeCandidate } from "@/lib/engine/advancedIntelligence";

export type OptionsPanel = {
  expiry: string | null;
  expiryKind: string | null;
  isExpiryDay: boolean;
  atmStrike: number | null;
  totalCallOi: number | null;
  totalPutOi: number | null;
  pcr: number | null;
  observationIntervalMs: number | null;
  cadenceSufficientFor1m: boolean;
  topStrikes: Array<{ strike: number; callOi: number | null; putOi: number | null; callOiChange5m: number | null; putOiChange5m: number | null; callOiChange15m:number|null; putOiChange15m:number|null; callOiSessionChange:number|null; putOiSessionChange:number|null; callLtp: number | null; putLtp: number | null; callIv: number | null; putIv: number | null }>;
  notes: string[];
  available: boolean;
  reason: string | null;
};

export type VolumePanel = {
  available: boolean;
  sourceLabel: string | null;
  poc: number | null;
  vah: number | null;
  val: number | null;
  hvn: number[];
  lvn: number[];
  vwap: number | null;
  vwapStdev: number | null;
  bands: VolumeProfile["bands"];
  totalVolume: number | null;
  relativeVolume: number | null;
  methodology: string;
  mappedFromFutures: boolean;
  mappedLevels: Array<{ label: string; futuresPrice: number; mappedSpot: number | null }>;
  mappingValidation: { available: boolean; quality: "high" | "degraded" | "unavailable"; matched: number; unmatched: number; maxSkewMs: number | null; medianSkewMs: number | null; basisMin: number | null; basisMax: number | null; contractSymbol: string | null; contractExpiry: string | null; reason: string; methodology: string };
};

export type HeavyweightAlignment = {
  available: false;
  reason: string;
  breadthProxy: { advancing: number | null; declining: number | null } | null;
};

export type EngineOutput = {
  instrument: {
    symbol: string;
    label: string;
    spotKey: string;
    tradingsymbol: string;
    isIndex: boolean;
    lotSize: number | null;
  };
  generatedAt: string;
  dataMode: "LIVE" | "HISTORICAL" | "UNAVAILABLE";
  tradingSession: string | null;
  marketStatus: { phase: string; istTime: string; istDate: string; isLiveSession: boolean; lastSessionDate: string | null };
  referencePrice: { price: number | null; source: string | null };
  spot: {
    ltp: number;
    change: number | null;
    changePct: number | null;
    open: number | null;
    dayHigh: number | null;
    dayLow: number | null;
    prevClose: number | null;
    sourceTimestamp: string | null;
    capturedAt: string;
    freshness: string;
    source: string;
  } | null;
  futures: {
    key: string;
    tradingsymbol: string;
    expiry: string;
    lotSize: number | null;
    ltp: number | null;
    oi: number | null;
    sourceTimestamp: string | null;
    capturedAt: string;
    freshness: string;
  } | null;
  futuresDiagnostics: {
    cachedKey: string | null;
    cachedTradingsymbol: string | null;
    resolutionAttempted: boolean;
    resolutionReason: string | null;
    resolutionCounts: { foRows: number; futRows: number; underlyingMatches: number; notExpired: number } | null;
    contractInUse: string | null;
  };
  basis: {
    basis: number | null;
    smoothedBasis: number | null;
    basisStdev: number | null;
    basisChange: number | null;
    basisAbnormal: boolean;
    mappingConfidence: number | null;
    samples: number;
    lastTimestampSkewMs: number | null;
    notes: string[];
  } | null;
  cadence: {
    evaluationIntervalMs: number;
    structuralScanMs: number;
    recentCandleRefreshMs: number;
    lastStructuralScanAt: string | null;
    nextStructuralScanAt: string | null;
    structuralScanSource: string | null;
    lastEvaluationAt: string;
    nextEvaluationAt: string;
    candleBundleFetchedAt: string | null;
  };
  chart: {
    timeframe: "5m" | "1m" | "2m" | "3m" | "10m" | "15m";
    baseCandles1m: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }>;
    formingCandle1m: { time:number; open:number; high:number; low:number; close:number; volume:number } | null;
    candles: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }>;
    /** Live-forming candle, displayed on the chart but NEVER used for structure. */
    formingCandle: { time: number; open: number; high: number; low: number; close: number; volume: number } | null;
    /** How much of the current IST session is actually present in the candle bundle. */
    session: {
      date: string;
      candleCount: number;
      latestCandleAt: string | null;
      currentSessionCovered: boolean;
      note: string;
    };
    daily: Array<{ time: number; open: number; high: number; low: number; close: number }>;
    overlays: Array<{
      id: string;
      label: string;
      kind: LevelKind;
      price: number;
      zoneHigh: number;
      zoneLow: number;
      score: number;
      coverage: number;
      trend: string;
      reaction: string;
      style: "immediate" | "primary" | "context";
      lifecycle: string;
    }>;
    profileLines: Array<{ label: string; price: number; style: string }>;
    mappedFuturesLines: Array<{ label: string; price: number; note: string }>;
  };
  levels: Level[];
  selection: {
    slots: Array<{ role: string; label: string; levelId: string | null; reason: string }>;
    immediateSupport: string | null;
    primarySupport: string | null;
    immediateResistance: string | null;
    primaryResistance: string | null;
    explanation: string;
  };
  options: OptionsPanel;
  buyerSellerControl: import("@/lib/engine/buyerSellerControl").BuyerSellerControl & { history: Array<{time:number;buyer:number;seller:number;control:number}> };
  futuresIntelligence: FuturesIntelligence;
  marketDepth: {source:"spot"|"futures";capturedAt:string;bid:Array<{price:number;quantity:number;orders:number|null}>;ask:Array<{price:number;quantity:number;orders:number|null}>;imbalance:number|null;spread:number|null;status:"available"|"unavailable"};
  optionIntelligence: { fiveMinute: StrikeIntelligence[]; fifteenMinute: StrikeIntelligence[]; strikeScores: Array<StrikeIntelligence & {directional:string;oiRatio:number|null;pcr:number|null;score:number;scoreBreakdown:{oiRatio:number|null;changeOi:number|null;pcr:number|null;crossCheck:number}}>; methodology: string };
  tradeCandidate: TradeCandidate | null;
  volume: VolumePanel;
  heavyweightAlignment: HeavyweightAlignment;
  dataQuality: DataQualityReport;
  alerts: Alert[];
  limitations: Limitation[];
  candleQuality: Array<{ timeframe: string; completed: number; duplicatesRemoved: number; invalidRemoved: number; missingIntervals: number; first: string | null; last: string | null; forming: string | null }>;
  api: {
    rateLimit: RateLimitStatus;
    instrumentMaster: ReturnType<typeof instrumentMasterStatus>;
    counts: ApiCounts | null;
    lastErrors: string[];
    feed: InstrumentState["feed"];
  };
  /**
   * Module registry with its update cycle. Every entry names the quantitative
   * module, what it contributes, and the cadence it refreshes on, so the
   * dashboard states explicitly which module produced each number.
   */
  modules: Array<{
    module: string;
    cycle: "10s" | "10min" | "on-evaluation";
    cadenceMs: number;
    status: "active" | "degraded" | "disabled";
    contributes: string;
    detail: string;
  }>;
  moduleStatus: Array<{ module: string; status: "active" | "degraded" | "disabled"; detail: string }>;
};



function freshnessFromAge(ageMs: number | null, freshMs: number, delayedMs: number): string {
  if (ageMs === null) return "missing";
  if (ageMs <= freshMs) return "fresh";
  if (ageMs <= delayedMs) return "delayed";
  return "stale";
}

function pickNearest<T extends { capturedAt: number }>(series: T[], t: number, toleranceMs: number): T | null {
  let best: T | null = null;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (const s of series) {
    const d = Math.abs(s.capturedAt - t);
    if (d < bestDelta) {
      bestDelta = d;
      best = s;
    }
  }
  return best && bestDelta <= toleranceMs ? best : null;
}

function spotAt(series: QuoteObservation[], t: number, toleranceMs = 20_000): number | null {
  const obs = pickNearest(series, t, toleranceMs);
  return obs?.quote.ltp ?? null;
}

/** Builds options behaviour for one level from the latest chain snapshot. */
function buildOptionsBehaviour(args: {
  state: InstrumentState;
  chainRows: Array<{ strike: number; call: OptionLegLite | null; put: OptionLegLite | null }>;
  oiMetrics: OiMetric[];
  level: Candidate;
  spotLtp: number | null;
  reaction: ReactionEvaluation;
  atr5m: number | null;
  now: number;
}): LevelOptionsBehaviour | null {
  const { state, chainRows, oiMetrics, level, spotLtp, reaction, atr5m, now } = args;
  if (!spotLtp || chainRows.length === 0) return null;
  const side: "CE" | "PE" = level.kind === "resistance" ? "CE" : "PE";
  const chainAge = state.chainCapturedAt ? now - state.chainCapturedAt : null;
  if (chainAge !== null && chainAge > ENGINE_CONFIG.options.chainMaxAgeMs) {
    return null;
  }

  const ranked = [...chainRows]
    .map((r) => ({ row: r, distance: Math.abs(r.strike - level.anchor) }))
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 4);

  const nearestStrikes = ranked.map(({ row, distance }) => {
    const leg = side === "CE" ? row.call : row.put;
    const metric = oiMetrics.find((m) => m.strike === row.strike && m.optionType === side);
    return {
      strike: row.strike,
      distanceAtr: atr5m ? round(safeDiv(distance, atr5m), 3) : null,
      oi: leg?.oi ?? metric?.oi ?? null,
      oiChange5m: metric?.change5m ?? null,
      ltp: leg?.ltp ?? metric?.ltp ?? null,
      ltpChange: metric?.ltpChange1m ?? null,
      iv: leg?.iv ?? metric?.iv ?? null,
      delta: leg?.delta ?? metric?.delta ?? null,
      distanceRaw: distance,
      leg,
      metric,
    };
  });

  const totalOi = nearestStrikes.reduce((s, k) => s + (k.oi ?? 0), 0);
  const oiChange = nearestStrikes.reduce((s, k) => s + (k.oiChange5m ?? 0), 0);
  const premChange = nearestStrikes.reduce((s, k) => s + (k.ltpChange ?? 0), 0);
  const underlyingChange = (() => {
    const series = state.spotSeries;
    if (series.length < 2) return null;
    const nowObs = series[series.length - 1];
    const oldObs = pickNearest(series, nowObs.capturedAt - 5 * 60_000, 90_000);
    if (!oldObs || oldObs.quote.ltp === null || nowObs.quote.ltp === null) return null;
    return nowObs.quote.ltp - oldObs.quote.ltp;
  })();

  const ivChange = nearestStrikes.reduce((s, k) => s + (k.metric?.iv !== null && k.metric?.iv !== undefined ? k.metric.iv : 0), 0);
  const interpretation = classifyOi({ oiChange, premiumChange: premChange, underlyingChange, ivChange });

  // Premium residual on the most relevant strike of the side.
  const relevantStrike = ranked[0]?.row.strike ?? null;
  const prevSnap = relevantStrike !== null
    ? [...state.oiSnapshots].filter((s) => s.strike === relevantStrike && s.optionType === side).sort((a, b) => a.capturedAt - b.capturedAt)
    : [];
  const residual =
    prevSnap.length >= 2
      ? computePremiumResidual({
          prev: prevSnap[prevSnap.length - 2],
          curr: prevSnap[prevSnap.length - 1],
          spotPrev: spotAt(state.spotSeries, prevSnap[prevSnap.length - 2].capturedAt),
          spotCurr: spotAt(state.spotSeries, prevSnap[prevSnap.length - 1].capturedAt),
          now,
        })
      : null;

  const bidQty = nearestStrikes.reduce((s, k) => s + (k.leg?.bidQty ?? 0), 0);
  const askQty = nearestStrikes.reduce((s, k) => s + (k.leg?.askQty ?? 0), 0);
  const imbalance = orderBookImbalance(bidQty > 0 ? bidQty : null, askQty > 0 ? askQty : null);

  let classification: LevelOptionsBehaviour["classification"] = "insufficient_evidence";
  const haveEvidence = oiChange !== 0 || premChange !== 0;
  if (!haveEvidence || (oiChange === 0 && premChange === 0)) {
    classification = reaction.acceptance
      ? level.kind === "resistance"
        ? "breakout_pressure"
        : "breakdown_pressure"
      : "insufficient_evidence";
  } else if (reaction.acceptance) {
    classification = level.kind === "resistance" ? "breakout_pressure" : "breakdown_pressure";
  } else if (level.kind === "resistance") {
    if (oiChange > 0 && premChange <= 0) classification = "probable_call_writing";
    else if (oiChange > 0 && premChange > 0) classification = underlyingChange !== null && underlyingChange > 0 ? "probable_call_buying" : "mixed_ambiguous";
    else if (oiChange < 0 && premChange > 0) classification = "call_short_covering";
    else if (oiChange < 0 && premChange <= 0) classification = "call_long_unwinding";
    else classification = "mixed_ambiguous";
  } else {
    if (oiChange > 0 && premChange >= 0) classification = "probable_put_writing";
    else if (oiChange > 0 && premChange < 0) classification = underlyingChange !== null && underlyingChange < 0 ? "probable_put_buying" : "mixed_ambiguous";
    else if (oiChange < 0 && premChange < 0) classification = "put_short_covering";
    else if (oiChange < 0 && premChange >= 0) classification = "put_long_unwinding";
    else classification = "mixed_ambiguous";
  }

  const availableCount = [
    totalOi > 0,
    oiChange !== 0 || state.oiSnapshots.length > 1,
    premChange !== 0 || state.oiSnapshots.length > 1,
    residual?.valid,
    imbalance !== null,
  ].filter(Boolean).length;
  const coverage = round((availableCount / 5) * 100, 1) ?? 0;

  const notes: string[] = [
    "OI interpretation is a heuristic classification of premium/underlying/OI behaviour — it is not a statement of who is writing or buying.",
    "OI increase alone is never treated as proof of resistance strength.",
  ];
  if (!state.optionExpiryKind) notes.push("Expiry kind unresolved from contract master");
  if (state.optionExpiryKind === "weekly") notes.push("Weekly expiry active: short-window OI and premium acceleration are weighted more heavily");
  if (residual && !residual.valid) notes.push(`Premium residual not usable: ${residual.reason}`);

  const evidence = nearestStrikes.map((k) => ({
    label: `${side} ${k.strike}`,
    detail: `OI ${k.oi ?? "unavailable"} · 5m OI Δ ${k.oiChange5m ?? "unavailable"} · LTP ${k.ltp ?? "unavailable"} · 1m LTP Δ ${
      k.ltpChange ?? "unavailable"
    } · IV ${k.iv ?? "unavailable"} · Δ ${k.delta ?? "unavailable"}`,
    intended: 1,
    awarded: 0,
    valid: k.oi !== null,
    source: "option-chain v2",
    timestamp: state.chainCapturedAt ? new Date(state.chainCapturedAt).toISOString() : null,
    freshness: chainAge === null ? "missing" : chainAge < 30_000 ? "fresh" : chainAge < ENGINE_CONFIG.options.chainMaxAgeMs ? "delayed" : "stale",
  }));

  return {
    levelId: level.id,
    side,
    nearestStrikes: nearestStrikes.map((k) => ({
      strike: k.strike,
      distanceAtr: k.distanceAtr,
      oi: k.oi,
      oiChange5m: k.oiChange5m,
      ltp: k.ltp,
      ltpChange: k.ltpChange,
      iv: k.iv,
      delta: k.delta,
    })),
    classification,
    classificationLabel: CLASSIFICATION_LABEL[classification],
    oiInterpretation: interpretation,
    premiumResidual: residual,
    orderBookImbalance: imbalance,
    coverage,
    evidence: evidence as LevelOptionsBehaviour["evidence"],
    notes,
  };
}

type OptionLegLite = {
  oi: number | null;
  prevOi: number | null;
  ltp: number | null;
  iv: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  bidQty: number | null;
  askQty: number | null;
  bidPrice: number | null;
  askPrice: number | null;
  volume: number | null;
};

/**
 * The authoritative per-instrument evaluation. Reads only validated, real
 * Upstox data; every unavailable input is disclosed instead of substituted.
 */
export async function runEngine(symbol: string, token: string): Promise<EngineOutput> {
  const state = getInstrumentState(symbol);
  const now = Date.now();
  const limitations: Limitation[] = [];
  const moduleStatus: EngineOutput["moduleStatus"] = [];
  const modules: EngineOutput["modules"] = [];
  // Limitations describe THIS evaluation only. Carrying stale disclosures
  // forward made a resolved contract keep reporting "futures unavailable"
  // forever after a transient first-cycle failure.
  state.limitations = [];

  /* ------------------------------ instrument resolution (cached in state) */
  // A previously resolved contract is reused verbatim so a transient
  // instrument-master failure can never blank the terminal. When nothing is
  // cached we resolve now and record the rejection reason either way.
  let cachedFutures =
    state.futuresKey && state.futuresTradingsymbol
      ? {
          instrumentKey: state.futuresKey,
          tradingsymbol: state.futuresTradingsymbol,
          expiry: state.futuresExpiry ?? "",
          lotSize: state.futuresLotSize ?? state.lotSize,
        }
      : null;
  if (cachedFutures && cachedFutures.expiry && cachedFutures.expiry < istDateString(new Date(now))) cachedFutures = null;

  let underlying: ResolvedUnderlying;
  let futures: ResolvedFutures | null = cachedFutures;
  let futuresResolution: Awaited<ReturnType<typeof resolveFuturesWithReason>> | null = null;
  let expiries: ExpiryList | null = null;
  try {
    underlying = await resolveUnderlying(symbol);
    if (!cachedFutures) {
      futuresResolution = await resolveFuturesWithReason(symbol);
      if (futuresResolution.contract) {
        futures = futuresResolution.contract;
        if (state.futuresKey && state.futuresKey !== futures.instrumentKey) {
          state.futuresCandles = [];
          state.futuresSeries = [];
          state.basisPoints = [];
        }
        state.futuresKey = futures.instrumentKey;
        state.futuresTradingsymbol = futures.tradingsymbol;
        state.futuresExpiry = futures.expiry;
        if (futures.lotSize !== null) state.futuresLotSize = futures.lotSize;
      }
      else {
        state.futuresKey = null; state.futuresTradingsymbol = null; state.futuresExpiry = null;
        state.futuresCandles = []; state.futuresSeries = []; state.basisPoints = [];
      }
      state.futuresResolutionReason = futuresResolution.reason;
      state.futuresResolutionCounts = futuresResolution.counts;
    }
    state.futuresResolutionAttempted = !cachedFutures;
    state.resolved = { underlying, futures, resolvedAt: now };
    state.spotKey = underlying.spotKey;
    state.isIndex = underlying.isIndex;
    state.lotSize = underlying.lotSize;

    if (!futures) {
      limitations.push({
        code: "futures_unavailable",
        detail: `No active futures contract is in use for this underlying, so futures volume, depth and basis mapping are disabled. ${
          futuresResolution?.reason ??
          state.futuresResolutionReason ??
          "no futures contract could be resolved from the instrument master for this underlying"
        }`,
      });
    }

    expiries = await resolveExpiries(symbol);
    if (expiries.current) {
      state.optionExpiry = expiries.current;
      state.optionExpiryKind = expiries.expiries.find((e) => e.date === expiries?.current)?.kind ?? null;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    pushError(state, `Instrument resolution failed: ${message}`);
    if (!state.resolved) {
      // Nothing cached and nothing resolvable: the engine cannot proceed truthfully.
      throw err;
    }
    underlying = state.resolved.underlying;
    futures = state.resolved.futures;
    limitations.push({ code: "instrument_resolution_degraded", detail: `Live instrument-master refresh failed (${message}); the previously resolved contract mapping is being used` });
  }

  /* --------------------------------------------- candle collection (2 cycles)
   * Structural scan (every 10 minutes): the full multi-timeframe historical
   * bundle — 5 REST calls — from which swings, zones and the volume profile are
   * rebuilt. Structural coordinates only change here.
   *
   * Recent refresh (every 15 seconds): a single intraday 1-minute call merged
   * into the cached bundle so the chart, reaction geometry and absorption
   * evidence stay current without recomputing structure.
   */
  const candleAge = state.candlesFetchedAt ? now - state.candlesFetchedAt : Number.POSITIVE_INFINITY;
  const structuralDue = !state.candles || candleAge > ENGINE_CONFIG.scheduler.structuralScanMs;
  const recentDue = candleAge > ENGINE_CONFIG.scheduler.recentCandleRefreshMs;

  if (structuralDue) {
    try {
      state.candles = await fetchTimeframeBundle(underlying.spotKey, token);
      if (state.futuresKey) {
        try {
          const [fh, fi] = await Promise.all([
            fetchHistoricalCandles(state.futuresKey, { unit: "minutes", interval: 1, from: istDateString(new Date(now - ENGINE_CONFIG.scheduler.historyDays * 86_400_000)), to: istDateString(new Date(now)) }, token),
            fetchIntradayCandles(state.futuresKey, "1minute", token),
          ]);
          state.futuresCandles = mergeCandles(toCandles(fh), toCandles(fi));
        } catch (fErr) {
          limitations.push({ code: "futures_candles_unavailable", detail: `Futures candles unavailable; index spot-mapped volume profile disabled: ${fErr instanceof Error ? fErr.message : String(fErr)}` });
          state.futuresCandles = [];
        }
      }
      state.candlesFetchedAt = now;
      state.lastStructuralScanAt = now;
      state.structuralScanSource = "full multi-timeframe historical bundle";
    } catch (err) {
      const message = err instanceof UpstoxError ? `${err.kind}: ${err.detail}` : String(err);
      if (!state.candles) {
        pushError(state, `Candle collection failed: ${message}`);
        limitations.push({ code: "candles_unavailable", detail: message });
      }
    }
  } else if (recentDue) {
    // Lightweight top-up: intraday 1-minute candles only (1 REST call).
    try {
      const fresh1m = toCandles(await fetchIntradayCandles(underlying.spotKey, "1minute", token));
      const existing = state.candles;
      if (fresh1m.length > 0 && existing) {
        const merged1m = mergeCandles(existing.m1, fresh1m);
        state.candles = {
          ...existing,
          m1: merged1m,
          m5: toCandles(resample(merged1m, 5)),
          m15: toCandles(resample(merged1m, 15)),
          fetchedAt: new Date(now),
        };
        if (state.futuresKey) {
          try {
            const freshFutures = toCandles(await fetchIntradayCandles(state.futuresKey, "1minute", token));
            if (freshFutures.length) state.futuresCandles = mergeCandles(state.futuresCandles, freshFutures);
          } catch (fErr) {
            limitations.push({ code: "futures_candle_refresh_failed", detail: `Futures 1m refresh failed; mapped profile uses last validated futures candles: ${fErr instanceof Error ? fErr.message : String(fErr)}` });
          }
        }
        state.candlesFetchedAt = now;
        state.structuralScanSource = `cached structural bundle + intraday 1m top-up (${fresh1m.length} candle(s))`;
      }
    } catch (err) {
      const message = err instanceof UpstoxError ? `${err.kind}: ${err.detail}` : String(err);
      // A failed top-up must not discard the cached bundle; it is disclosed.
      limitations.push({ code: "recent_candle_refresh_failed", detail: `${message} — continuing on the cached candle bundle` });
    }
  }
  if (state.lastStructuralScanAt === null) {
    state.lastStructuralScanAt = state.candlesFetchedAt;
    state.structuralScanSource = state.candles ? "initial structural scan" : state.structuralScanSource;
  }

  /* ------------------------------------------------ batched quote snapshot */
  const quoteKeys = [underlying.spotKey, ...(state.futuresKey ? [state.futuresKey] : [])];
  let quotes: Record<string, QuoteSnapshot> = {};
  try {
    quotes = await fetchQuotes(quoteKeys, token);
  } catch (err) {
    const message = err instanceof UpstoxError ? `${err.kind}: ${err.detail}` : String(err);
    pushError(state, `Quote snapshot failed: ${message}`);
    limitations.push({ code: "quotes_unavailable", detail: message });
  }

  const spotObs: QuoteObservation | null = quotes[underlying.spotKey]
    ? { capturedAt: now, sourceTimestamp: quotes[underlying.spotKey].networkTimestamp?.getTime() ?? null, quote: quotes[underlying.spotKey] }
    : null;
  const futObs: QuoteObservation | null =
    state.futuresKey && quotes[state.futuresKey]
      ? { capturedAt: now, sourceTimestamp: quotes[state.futuresKey].networkTimestamp?.getTime() ?? null, quote: quotes[state.futuresKey] }
      : null;
  if (spotObs) pushQuote(state.spotSeries, spotObs);
  if (futObs) pushQuote(state.futuresSeries, futObs);

  if (spotObs && futObs) {
    state.basisPoints.push({
      spotLtp: spotObs.quote.ltp,
      futuresLtp: futObs.quote.ltp,
      spotTimestamp: spotObs.sourceTimestamp,
      futuresTimestamp: futObs.sourceTimestamp,
      capturedAt: now,
    });
    if (state.basisPoints.length > 400) state.basisPoints.splice(0, state.basisPoints.length - 400);
  }

  /* -------------------------------------------- option-chain snapshot (throttled) */
  const chainAge = state.chainCapturedAt ? now - state.chainCapturedAt : Number.POSITIVE_INFINITY;
  if (state.optionExpiry && (!state.chainCapturedAt || chainAge >= ENGINE_CONFIG.rate.optionChainRefreshMs)) {
    try {
      const chain = await fetchOptionChain(underlying.spotKey, state.optionExpiry, token);
      const snaps: OiSnapshot[] = [];
      for (const row of chain.rows) {
        for (const [type, leg] of [
          ["CE", row.call],
          ["PE", row.put],
        ] as const) {
          if (!leg) continue;
          snaps.push({
            capturedAt: now,
            sourceTimestamp: null,
            strike: row.strike,
            optionType: type,
            oi: leg.oi,
            prevOi: leg.prevOi,
            ltp: leg.ltp,
            prevClose: leg.prevClose,
            iv: leg.iv,
            delta: leg.delta,
            gamma: leg.gamma,
            theta: leg.theta,
            vega: leg.vega,
            volume: leg.volume,
            bidPrice: leg.bidPrice,
            askPrice: leg.askPrice,
            bidQty: leg.bidQty,
            askQty: leg.askQty,
          });
        }
      }
      pushOiSnapshots(state.oiSnapshots, snaps);
      void persistOiSnapshots(symbol, state.optionExpiry as string, snaps);
      state.chainCapturedAt = now;
      state.chainExpiry = chain.expiry;
      state.chainRowCount = chain.rows.length;
      state.chainSourceTimestamp = null;
    } catch (err) {
      const message = err instanceof UpstoxError ? `${err.kind}: ${err.detail}` : String(err);
      pushError(state, `Option chain failed: ${message}`);
      limitations.push({ code: "option_chain_unavailable", detail: message });
    }
  }

  /* ------------------------------------------------------- market/session */
  const nowDate = new Date(now);
  const open = isMarketOpen(nowDate);
  const lastSpot = state.spotSeries.length ? state.spotSeries[state.spotSeries.length - 1] : null;
  const lastSpotAge = lastSpot ? now - lastSpot.capturedAt : null;
  const dataMode: EngineOutput["dataMode"] = !lastSpot ? "UNAVAILABLE" : open && lastSpotAge !== null && lastSpotAge <= ENGINE_CONFIG.freshness.quoteMaxAgeMs * 4 ? "LIVE" : "HISTORICAL";

  const bundle = state.candles;
  const sessionDates = bundle ? Array.from(new Set(bundle.m1.map((c) => istDateString(new Date(c.time))))) : [];
  const tradingSession = open ? istDateString(nowDate) : sessionDates.length ? sessionDates[sessionDates.length - 1] : istDateString(nowDate);
  state.tradingSession = tradingSession;

  /* ------------------------------------------------------ validations */
  const v1 = bundle ? validateCandles(bundle.m1, "1m", now) : null;
  const v5 = bundle ? validateCandles(bundle.m5, "5m", now) : null;
  const v15 = bundle ? validateCandles(bundle.m15, "15m", now) : null;
  const vd = bundle ? validateCandles(bundle.daily, "1d", now) : null;

  const atrM1 = v1 ? atr(v1.candles) : null;
  const atr5m = v5 ? atr(v5.candles) : null;
  const atr15m = v15 ? atr(v15.candles) : null;
  const atr1d = vd ? atr(vd.candles) : null;

  const spotLtp = lastSpot?.quote.ltp ?? null;
  /**
   * Reference price used for candidate relevance and level selection.
   *
   * The live spot quote is preferred. When the quote endpoint is unavailable
   * (for example an expired token) the close of the last COMPLETED candle is
   * used instead so that support and resistance slots still resolve from real,
   * timestamped candle data rather than collapsing to "no valid spot price".
   * The source is disclosed so a candle-derived reference is never mistaken
   * for a live quote.
   */
  const lastCompletedClose = v5 && v5.candles.length ? v5.candles[v5.candles.length - 1].close : null;
  const referencePrice = spotLtp ?? lastCompletedClose;
  const referencePriceSource =
    spotLtp !== null
      ? "live spot quote"
      : lastCompletedClose !== null
        ? `last completed 5m candle close (${v5 && v5.candles.length ? new Date(v5.candles[v5.candles.length - 1].time).toISOString() : "n/a"}) — live spot quote unavailable`
        : null;
  if (spotLtp === null && lastCompletedClose !== null) {
    limitations.push({
      code: "reference_price_from_candle",
      detail: `Live spot quote unavailable; ${referencePriceSource} is used as the reference price for level selection and relevance`,
    });
  }
  const spotQuote = lastSpot?.quote ?? null;

  /* ------------------------------------- Module 2 — futures basis mapping */
  const basis = state.futuresKey && futObs
    ? computeBasis(state.basisPoints, { tradingsymbol: state.futuresTradingsymbol ?? "", expiry: state.futuresExpiry ?? "", rolloverWindow: false })
    : null;
  if (!state.futuresKey) {
    moduleStatus.push({ module: "Futures-to-Spot Basis Mapping", status: "disabled", detail: "No futures contract available for this underlying" });
    modules.push({ module: "Module 2 — Futures-to-Spot Basis Mapping", cycle: "10s", cadenceMs: ENGINE_CONFIG.scheduler.evaluationIntervalMs, status: "disabled", contributes: "Basis, mapped futures levels, futures depth imbalance", detail: "No futures contract available for this underlying" });
  } else if (!futObs) {
    moduleStatus.push({ module: "Futures-to-Spot Basis Mapping", status: "degraded", detail: "Futures quote unavailable in the latest batch" });
    modules.push({ module: "Module 2 — Futures-to-Spot Basis Mapping", cycle: "10s", cadenceMs: ENGINE_CONFIG.scheduler.evaluationIntervalMs, status: "degraded", contributes: "Basis, mapped futures levels, futures depth imbalance", detail: "Futures quote unavailable in the latest batch" });
  } else {
    moduleStatus.push({ module: "Futures-to-Spot Basis Mapping", status: "active", detail: `Basis ${basis?.basis ?? "n/a"} across ${basis?.samples ?? 0} synchronized observations` });
    modules.push({ module: "Module 2 — Futures-to-Spot Basis Mapping", cycle: "10s", cadenceMs: ENGINE_CONFIG.scheduler.evaluationIntervalMs, status: "active", contributes: "Basis, mapped futures levels, futures depth imbalance", detail: `Basis ${basis?.basis ?? "n/a"} across ${basis?.samples ?? 0} synchronized observations` });
  }

  /* ------------------------ Module 4 — volume profile (timestamp-mapped futures for indices) */
  const profileSourceKey = state.isIndex ? state.futuresKey : underlying.spotKey;
  const profileSourceLabel = state.isIndex
    ? `Timestamp-mapped ${state.futuresTradingsymbol ?? "futures contract"} profile on spot scale`
    : `Equity ${underlying.spotTradingsymbol} traded volume`;
  let profile: VolumeProfile | null = null;
  let mappedProfileCandles: Candle[] | null = null;
  let mappingValidation: VolumePanel["mappingValidation"] = { available:false, quality:"unavailable", matched:0, unmatched:0, maxSkewMs:null, medianSkewMs:null, basisMin:null, basisMax:null, contractSymbol:state.futuresTradingsymbol, contractExpiry:state.futuresExpiry, reason:"Spot/futures mapped profile not applicable", methodology:"" };
  if (state.isIndex) {
    const validatedFutures = validateCandles(state.futuresCandles, "1m", now);
    const mapped = buildTimestampMappedSpotProfile({ futures: validatedFutures.candles, spot: v1?.candles ?? [], sessionDate: tradingSession, maxSkewMs:60_000, minMatches:10 });
    profile = mapped.profile;
    mappedProfileCandles = mapped.mappedCandles;
    mappingValidation = { available:mapped.available, quality:mapped.quality, matched:mapped.matched, unmatched:mapped.unmatched, maxSkewMs:mapped.maxSkewMs, medianSkewMs:mapped.medianSkewMs, basisMin:mapped.basisMin, basisMax:mapped.basisMax, contractSymbol:state.futuresTradingsymbol, contractExpiry:state.futuresExpiry, reason:mapped.reason, methodology:mapped.methodology };
    if (!mapped.available) limitations.push({code:"spot_mapped_profile_unavailable",detail:mapped.reason});
  } else if (bundle) {
    profile = buildVolumeProfile(bundle.m1, tradingSession);
  }
  if (!profile) {
    moduleStatus.push({ module: "Volume Profile & Absorption", status: "degraded", detail: "Insufficient session candles for a session volume profile" });
    modules.push({ module: "Module 4 — Volume Profile & Absorption", cycle: "10s", cadenceMs: ENGINE_CONFIG.scheduler.evaluationIntervalMs, status: "degraded", contributes: "POC/VAH/VAL/VWAP confluence, absorption, relative volume", detail: "Insufficient session candles for a session volume profile" });
  } else {
    moduleStatus.push({ module: "Volume Profile & Absorption", status: "active", detail: `POC ${profile.poc}, VAH ${profile.vah}, VAL ${profile.val} from ${profileSourceLabel}` });
    modules.push({ module: "Module 4 — Volume Profile & Absorption", cycle: "10s", cadenceMs: ENGINE_CONFIG.scheduler.evaluationIntervalMs, status: "active", contributes: "POC/VAH/VAL/VWAP confluence, absorption, relative volume", detail: `POC ${profile.poc}, VAH ${profile.vah}, VAL ${profile.val} · session profile rebuilt each cycle` });
  }

  const relativeBase = state.isIndex && mappedProfileCandles ? toCandles(resample(mappedProfileCandles,5)) : (v5?.candles ?? []);
  const sessionM5 = relativeBase.filter((c) => istDateString(new Date(c.time)) === tradingSession);
  const priorSessions = relativeBase.filter((c) => istDateString(new Date(c.time)) !== tradingSession).slice(-1500);
  const relativeVolume = sessionM5.length ? computeRelativeVolume(sessionM5, priorSessions) : null;
  if (relativeVolume === null) {
    limitations.push({ code: "relative_volume_baseline_unavailable", detail: "Relative volume needs completed prior-session candles; only same-session evidence is used" });
  }

  /* --------------------------------- Module 3 — OI metrics from snapshots */
  const sessionOiSnapshots = state.oiSnapshots.filter(s => istDateString(new Date(s.capturedAt)) === tradingSession);
  const oiResult = computeOiMetrics(sessionOiSnapshots);
  const controlNow = buildBuyerSellerControl({ spot: state.spotSeries, futures: state.futuresSeries, oi: state.oiSnapshots, previous: state.lastOutput?.buyerSellerControl ?? null, now });
  const futuresSeries = [...state.futuresSeries].sort((a,b)=>a.capturedAt-b.capturedAt);
  const futuresNow = futuresSeries.at(-1) ?? null;
  const futuresBase5m = futuresSeries.find(x => futuresNow && futuresNow.capturedAt-x.capturedAt >= 5*60_000) ?? null;
  const futuresPriceChangePct = futuresNow && futuresBase5m && futuresNow.quote.ltp !== null && futuresBase5m.quote.ltp !== null && futuresBase5m.quote.ltp !== 0
    ? ((futuresNow.quote.ltp - futuresBase5m.quote.ltp) / futuresBase5m.quote.ltp) * 100 : null;
  const futuresOiChange = futuresNow?.quote.oi !== null && futuresNow?.quote.oi !== undefined && futuresBase5m?.quote.oi !== null && futuresBase5m?.quote.oi !== undefined
    ? futuresNow.quote.oi - futuresBase5m.quote.oi : null;
  const futuresIntelligence = classifyFuturesPosition(futuresPriceChangePct, futuresOiChange, futuresBase5m?.quote.oi ?? null, Boolean(futuresNow?.quote.volume && futuresBase5m?.quote.volume));

  const greeksAvailable = state.oiSnapshots.some((s) => s.delta !== null && s.iv !== null);
  if (state.oiSnapshots.length === 0) {
    moduleStatus.push({ module: "Options Intelligence", status: "disabled", detail: "No option-chain snapshot available — options pillar is not scored" });
    modules.push({ module: "Module 3 — Options Intelligence", cycle: "10s", cadenceMs: ENGINE_CONFIG.rate.optionChainRefreshMs, status: "disabled", contributes: "OI, OI velocity, premium residual, option depth imbalance", detail: "No option-chain snapshot available — options pillar is not scored" });
    limitations.push({ code: "options_unavailable", detail: "Option-chain endpoint returned no data (or expiry unresolved) — OI, OI velocity, premium residual and order-book imbalance are disabled" });
  } else {
    moduleStatus.push({
      module: "Options Intelligence",
      status: greeksAvailable ? "active" : "degraded",
      detail: `${state.oiSnapshots.length} timestamped OI observations across ${state.chainRowCount} strikes; Greeks ${greeksAvailable ? "present" : "partial/missing"}`,
    });
    modules.push({
      module: "Module 3 — Options Intelligence",
      cycle: "10s",
      cadenceMs: ENGINE_CONFIG.rate.optionChainRefreshMs,
      status: greeksAvailable ? "active" : "degraded",
      contributes: "OI, OI velocity, premium residual, option depth imbalance",
      detail: `${state.oiSnapshots.length} OI observations · chain refreshed every ${Math.round(ENGINE_CONFIG.rate.optionChainRefreshMs / 1000)}s · OI velocity recomputed every 10s`,
    });
  }

  /* ------------------------------- Module 1 — price-action candidates */
  const anchors = buildStructuralAnchors(vd?.candles ?? [], v1?.candles ?? [], nowDate);
  const pa = generateCandidates({
    m1: v1?.candles ?? [],
    m5: v5?.candles ?? [],
    m15: v15?.candles ?? [],
    cmp: referencePrice,
    atr5m,
    atrM1,
    anchors,
  });
  moduleStatus.push({
    module: "Price Action Candidate Generator",
    status: pa.candidates.length ? "active" : "degraded",
    detail: `${pa.candidates.length} qualified candidate(s)${pa.missing.length ? `; ${pa.missing.length} disclosed gaps` : ""}`,
  });
  modules.push({
    module: "Module 1 — Price Action Candidate Generator",
    cycle: "10min",
    cadenceMs: ENGINE_CONFIG.scheduler.structuralScanMs,
    status: pa.candidates.length ? "active" : "degraded",
    contributes: "Swings, supply/demand zones, equal highs/lows, PDH/PDL/PDC, opening range",
    detail: `Swing/zone detection re-run every cycle on the freshest candles; the full multi-timeframe historical bundle is re-scanned every ${Math.round(ENGINE_CONFIG.scheduler.structuralScanMs / 60000)} min`,
  });

  /* --------------------- mapped profile levels already reside on the spot price scale */
  const mappedLevels: VolumePanel["mappedLevels"] = [];

  /* --------------------------- per-candidate evaluation and scoring */
  const chainRowsLite = (() => {
    const snaps = state.oiSnapshots.filter((s) => s.capturedAt === state.chainCapturedAt);
    const byStrike = new Map<number, { strike: number; call: OptionLegLite | null; put: OptionLegLite | null }>();
    for (const s of snaps) {
      const entry = byStrike.get(s.strike) ?? { strike: s.strike, call: null, put: null };
      const leg: OptionLegLite = {
        oi: s.oi,
        prevOi: s.prevOi,
        ltp: s.ltp,
        iv: s.iv,
        delta: s.delta,
        gamma: s.gamma,
        theta: s.theta,
        vega: s.vega,
        bidQty: s.bidQty,
        askQty: s.askQty,
        bidPrice: s.bidPrice,
        askPrice: s.askPrice,
        volume: s.volume,
      };
      if (s.optionType === "CE") entry.call = leg;
      else entry.put = leg;
      byStrike.set(s.strike, entry);
    }
    return Array.from(byStrike.values()).sort((a, b) => a.strike - b.strike);
  })();

  const levels: Level[] = [];
  const newAlerts: Alert[] = [];

  for (const candidate of pa.candidates) {
    const reaction = evaluateReaction({ level: candidate, m5: v5?.candles ?? [], atr5m, atr1m: atrM1, cmp: referencePrice });
    const breakSweep: BreakSweepResult = detectBreakAndSweep({
      level: candidate,
      m5: v5?.candles ?? [],
      m1: v1?.candles ?? [],
      atr5m,
      atr1m: atrM1,
      relativeVolume,
      vwap: profile?.vwap ?? null,
    });
    const interactingM5 = sessionM5.filter((c) => (candidate.kind === "resistance" ? c.high >= candidate.zoneLow : c.low <= candidate.zoneHigh)).slice(-12);
    const absorption = detectAbsorption({
      recentCandles: interactingM5,
      zoneHigh: candidate.zoneHigh,
      zoneLow: candidate.zoneLow,
      atr5m,
      relativeVolume,
    });
    const optionsBehaviour = buildOptionsBehaviour({
      state,
      chainRows: chainRowsLite,
      oiMetrics: oiResult.metrics,
      level: candidate,
      spotLtp: referencePrice,
      reaction,
      atr5m,
      now,
    });

    const futuresImbalance = futObs
      ? orderBookImbalance(futObs.quote.totalBidQty, futObs.quote.totalAskQty)
      : null;
    const futuresImbalanceAgeMs = futObs ? now - futObs.capturedAt : null;

    const { score, reaction: reactionFinal, absorption: absorptionFinal } = scoreLevel({
      level: candidate,
      cmp: referencePrice,
      atr5m,
      reaction,
      options: optionsBehaviour,
      futuresImbalance,
      futuresImbalanceAgeMs,
      profile,
      profileSourceLabel,
      absorption,
      relativeVolume,
      buyerSellerScore: candidate.kind === "support" ? controlNow.buyer : controlNow.seller,
      buyerSellerEvidence: controlNow.evidence,
      futuresPositionScore: futuresIntelligence.position === "insufficient_evidence" ? null : (candidate.kind === "support" ? (["long_buildup_candidate","short_covering_candidate"].includes(futuresIntelligence.position) ? futuresIntelligence.score : futuresIntelligence.score === null ? null : 100-futuresIntelligence.score) : (["short_buildup_candidate","long_unwinding_candidate"].includes(futuresIntelligence.position) ? futuresIntelligence.score : futuresIntelligence.score === null ? null : 100-futuresIntelligence.score)),
      futuresPositionLabel: futuresIntelligence.position,
      futuresEvidence: futuresIntelligence.evidence,
      now,
    });

    const runtime = state.levels.get(candidate.id);
    const history = runtime?.history ?? [];
    const trend = evaluateTrend(history, score.base);

    // Lifecycle transitions (structural changes only — never moved by ticks).
    let lifecycle = runtime?.level.state.lifecycle ?? (reactionFinal.tests > 0 ? "tested" : "active");
    let broken = runtime?.level.state.broken ?? false;
    let roleReversed = runtime?.level.state.roleReversed ?? false;
    let flippedFrom = runtime?.level.state.flippedFrom ?? null;
    let flipAt = runtime?.level.state.flipAt ?? null;

    if (breakSweep.break === "confirmed" && !broken) {
      lifecycle = "broken";
      broken = true;
      newAlerts.push({
        id: `${symbol}:break:${candidate.id}:${Date.now()}`,
        at: new Date(now).toISOString(),
        severity: "critical",
        category: "level_break",
        title: `${candidate.kind === "support" ? "Support" : "Resistance"} confirmed break at ${candidate.anchor}`,
        message: `Completed candle closed beyond the zone with ${breakSweep.breakPenetrationAtr} ATR penetration. Evidence: ${breakSweep.evidence.join(" | ")}`,
        evidence: breakSweep.evidence,
        dedupeKey: `break:${candidate.id}`,
      });
    } else if (breakSweep.break === "failed" && broken) {
      lifecycle = "role_reversed";
      roleReversed = true;
      flippedFrom = candidate.kind;
      flipAt = new Date(now).toISOString();
      newAlerts.push({
        id: `${symbol}:flip:${candidate.id}:${Date.now()}`,
        at: new Date(now).toISOString(),
        severity: "warn",
        category: "role_reversal",
        title: `Role reversal evidence at ${candidate.anchor}`,
        message: `Break attempt failed and price re-entered the zone — previous ${candidate.kind} is being re-evaluated as ${candidate.kind === "support" ? "resistance" : "support"}. ${breakSweep.detail}`,
        evidence: breakSweep.evidence,
        dedupeKey: `flip:${candidate.id}`,
      });
    } else if (breakSweep.break === "retest") {
      lifecycle = "tested";
    } else if (broken) {
      lifecycle = "broken";
    } else if (trend.trend === "strengthening") {
      lifecycle = "strengthening";
    } else if (trend.trend === "weakening") {
      lifecycle = "weakening";
    } else if (reactionFinal.tests > 0) {
      lifecycle = "tested";
    }

    if (breakSweep.sweep === "confirmed_rejection_after_sweep" || breakSweep.sweep === "probable_sweep") {
      newAlerts.push({
        id: `${symbol}:sweep:${candidate.id}:${Date.now()}`,
        at: new Date(now).toISOString(),
        severity: "warn",
        category: "liquidity_sweep",
        title: `${breakSweep.sweep === "probable_sweep" ? "Probable liquidity sweep" : "Confirmed rejection after sweep"} at ${candidate.anchor}`,
        message: `Wick ${breakSweep.sweepDistanceAtr} ATR(1m) beyond the zone boundary with a close back inside. The engine does not infer participant intent; this is a price/volume pattern classification. ${breakSweep.detail}`,
        evidence: breakSweep.evidence,
        dedupeKey: `sweep:${candidate.id}:${breakSweep.sweep}`,
      });
    }

    if (trend.trend === "strengthening" || trend.trend === "weakening") {
      newAlerts.push({
        id: `${symbol}:trend:${candidate.id}:${trend.trend}:${Date.now()}`,
        at: new Date(now).toISOString(),
        severity: "info",
        category: `level_${trend.trend}`,
        title: `${candidate.kind === "support" ? "Support" : "Resistance"} ${trend.trend} at ${candidate.anchor}`,
        message: `Base score moved by ${trend.delta} (${trend.basis}). Pillars: PA ${score.pillars.pa.awarded}/${score.pillars.pa.max}, Buyer/Seller ${score.pillars.buyerSeller.awarded}/${score.pillars.buyerSeller.max}, Options ${score.pillars.options.awarded}/${score.pillars.options.max}, Futures ${score.pillars.futures.awarded}/${score.pillars.futures.max}, Volume ${score.pillars.volume.awarded}/${score.pillars.volume.max}, Reaction ${score.pillars.reaction.awarded}/${score.pillars.reaction.max}. Coverage ${score.coverage}%.`,
        evidence: [score.method, ...score.pillars.pa.evidence.filter((e) => !e.valid).map((e) => `Missing: ${e.label}`)],
        dedupeKey: `trend:${candidate.id}:${trend.trend}`,
      });
    }

    const reason = [
      `${candidate.originType.replace(/_/g, " ")} anchored on ${candidate.timeframe} completed candles at ${candidate.originTime}`,
      `zone ${round(candidate.zoneLow, 2)}–${round(candidate.zoneHigh, 2)}`,
      reactionFinal.detail,
      optionsBehaviour ? `Options: ${optionsBehaviour.classificationLabel} (coverage ${optionsBehaviour.coverage}%)` : "Options evidence unavailable",
      absorptionFinal.classification !== "insufficient_evidence" ? absorptionFinal.detail : "Absorption evidence insufficient",
      breakSweep.detail,
      `Coverage ${score.coverage}%${score.provisional ? " — score is provisional" : ""}${score.insufficient ? " — insufficient evidence" : ""}`,
      pa.missing.length ? `Disclosed gaps: ${pa.missing.join("; ")}` : "",
    ]
      .filter(Boolean)
      .join(" · ");

    const level: Level = {
      id: candidate.id,
      kind: candidate.kind,
      originType: candidate.originType,
      anchor: candidate.anchor,
      zoneHigh: candidate.zoneHigh,
      zoneLow: candidate.zoneLow,
      mid: round((candidate.zoneHigh + candidate.zoneLow) / 2, 2) ?? candidate.anchor,
      timeframe: candidate.timeframe,
      originTime: candidate.originTime,
      impulseAtr: candidate.impulseAtr,
      tests: reactionFinal.tests,
      lastTestAt: reactionFinal.lastTestAt,
      bounceEfficiency: bounceEfficiency(reactionFinal.bounceEfficiency, atr5m),
      confluence: candidate.confluence,
      score,
      state: {
        lifecycle,
        trend: trend.trend,
        reaction: reactionFinal.class,
        broken,
        roleReversed,
        flippedFrom,
        flipAt,
      },
      history: [...history, { at: new Date(now).toISOString(), score: score.base, coverage: score.coverage }].slice(-60),
      reason,
      distanceFromCmpPct: computeRelevancePct(candidate.anchor, referencePrice),
    };

    const prevRuntime = state.levels.get(candidate.id);
    state.levels.set(candidate.id, {
      level,
      history: level.history,
      firstSeenAt: prevRuntime?.firstSeenAt ?? level.originTime,
      lastUpdatedAt: new Date(now).toISOString(),
      trendBasis: trend.basis,
    });
    levels.push(level);
  }

  if (levels.length === 0) {
    limitations.push({
      code: "no_qualified_levels",
      detail: pa.missing.length
        ? `No candidate passed qualification. Disclosed reasons: ${pa.missing.join("; ")}`
        : "No candidate passed qualification — the engine will not fabricate a support or resistance level.",
    });
    moduleStatus.push({ module: "Level Selection", status: "degraded", detail: "No qualified levels — four slots are targets, never mandatory outputs" });
    modules.push({ module: "Module 14 — Level Selection", cycle: "on-evaluation", cadenceMs: ENGINE_CONFIG.scheduler.evaluationIntervalMs, status: "degraded", contributes: "Immediate / Primary Support and Resistance slots", detail: "No qualified levels — four slots are targets, never mandatory outputs" });
  } else {
    moduleStatus.push({ module: "Level Selection", status: "active", detail: `${levels.length} qualified level(s) ranked by distance, structure and confluence` });
    modules.push({ module: "Module 14 — Level Selection", cycle: "on-evaluation", cadenceMs: ENGINE_CONFIG.scheduler.evaluationIntervalMs, status: "active", contributes: "Immediate / Primary Support and Resistance slots", detail: `${levels.length} qualified level(s) re-ranked every 10 s on distance, structure and confluence` });
  }

  /* --------------------------------------- Module 7 — data quality */
  const lastFutAge = futObs ? now - futObs.capturedAt : null;
  const dataQuality = buildDataQuality({
    spotQuoteAgeMs: spotObs ? now - (spotObs.sourceTimestamp ?? spotObs.capturedAt) : null,
    futuresQuoteAgeMs: futObs ? now - (futObs.sourceTimestamp ?? futObs.capturedAt) : null,
    chainAgeMs: state.chainCapturedAt ? now - state.chainCapturedAt : null,
    depthAgeMs: futObs ? now - (futObs.sourceTimestamp ?? futObs.capturedAt) : null,
    candleIntervals: [
      { timeframe: "1m", completed: v1?.candles.length ?? 0, missing: v1?.missingIntervals ?? 0, lastAgeMs: v1?.lastTimestamp ? now - new Date(v1.lastTimestamp).getTime() : null },
      { timeframe: "5m", completed: v5?.candles.length ?? 0, missing: v5?.missingIntervals ?? 0, lastAgeMs: v5?.lastTimestamp ? now - new Date(v5.lastTimestamp).getTime() : null },
      { timeframe: "15m", completed: v15?.candles.length ?? 0, missing: v15?.missingIntervals ?? 0, lastAgeMs: v15?.lastTimestamp ? now - new Date(v15.lastTimestamp).getTime() : null },
      { timeframe: "1d", completed: vd?.candles.length ?? 0, missing: 0, lastAgeMs: vd?.lastTimestamp ? now - new Date(vd.lastTimestamp).getTime() : null },
    ],
    basisSkewMs: basis?.lastTimestampSkewMs ?? null,
    basisSamples: basis?.samples ?? 0,
    oiObservationIntervalMs: oiResult.observationIntervalMs,
    greeksAvailable,
    instrumentMappingOk: Boolean(state.spotKey),
    sessionComplete: sessionM5.length > 0,
    contractValid: Boolean(state.optionExpiry),
  });
  moduleStatus.push({
    module: "Data Quality & Confidence",
    status: dataQuality.overallCoverage && dataQuality.overallCoverage >= ENGINE_CONFIG.score.minCoverageForConfident ? "active" : "degraded",
    detail: `Overall coverage ${dataQuality.overallCoverage ?? 0}% — ${dataQuality.checks.filter((c) => c.status !== "pass").length} check(s) not passing`,
  });
  modules.push({
    module: "Module 7 — Data Quality & Confidence",
    cycle: "on-evaluation",
    cadenceMs: ENGINE_CONFIG.scheduler.evaluationIntervalMs,
    status: dataQuality.overallCoverage && dataQuality.overallCoverage >= ENGINE_CONFIG.score.minCoverageForConfident ? "active" : "degraded",
    contributes: "Coverage, freshness, validity gates for every published number",
    detail: `Overall coverage ${dataQuality.overallCoverage ?? 0}% re-validated every 10 s`,
  });

  modules.push({
    module: "Module 5 — Dynamic Strength Scoring Engine",
    cycle: "on-evaluation",
    cadenceMs: ENGINE_CONFIG.scheduler.evaluationIntervalMs,
    status: levels.length ? "active" : "degraded",
    contributes: "PA 35 + Options 25 + Volume 20 + Reaction 20 base score, coverage, trend",
    detail: "All four pillars recomputed every 10 s from the freshest evidence",
  });
  modules.push({
    module: "Module 6 — Dynamic State Machine",
    cycle: "on-evaluation",
    cadenceMs: ENGINE_CONFIG.scheduler.evaluationIntervalMs,
    status: levels.length ? "active" : "degraded",
    contributes: "Strength trend, reaction classification, lifecycle, break/sweep, role reversal",
    detail: "Trend, reaction and lifecycle evaluated every 10 s with hysteresis; coordinates only move on confirmed structure",
  });
  for (const warning of dataQuality.checks.filter((c) => c.status === "warn" || c.status === "fail")) {
    if (warning.status === "fail") {
      newAlerts.push({
        id: `dq:${warning.name}:${Date.now()}`,
        at: new Date(now).toISOString(),
        severity: "warn",
        category: "data_quality",
        title: `Data quality failure: ${warning.name}`,
        message: warning.detail,
        evidence: [warning.detail],
        dedupeKey: `dq:${warning.name}`,
      });
    }
  }
  if (dataQuality.overallCoverage !== null && dataQuality.overallCoverage < ENGINE_CONFIG.score.provisionalCoverage) {
    newAlerts.push({
      id: `lowconf:${symbol}:${Date.now()}`,
      at: new Date(now).toISOString(),
      severity: "critical",
      category: "low_confidence",
      title: "Low data confidence",
      message: `Overall coverage ${dataQuality.overallCoverage}% is below the ${ENGINE_CONFIG.score.provisionalCoverage}% threshold — all scores are marked insufficient evidence.`,
      evidence: dataQuality.checks.filter((c) => c.status !== "pass").map((c) => `${c.name}: ${c.detail}`),
      dedupeKey: `lowconf:${symbol}`,
    });
  }

  /* ------------------------------------------ heavyweight alignment */
  const heavyweightAlignment: HeavyweightAlignment = {
    available: false,
    reason:
      "Upstox API does not publish index constituent membership or constituent weights, and provides no per-constituent contribution field. To avoid fabricating a fixed five-stock proxy, this module is disabled and shown as unavailable. Directional context is limited to the underlying's own futures, options and volume evidence.",
    breadthProxy: null,
  };

  /* ----------------------------------------------- options panel */
  const latestSnaps = state.oiSnapshots.filter((s) => s.capturedAt === state.chainCapturedAt);
  const totalCallOi = latestSnaps.filter((s) => s.optionType === "CE").reduce((s, x) => s + (x.oi ?? 0), 0);
  const totalPutOi = latestSnaps.filter((s) => s.optionType === "PE").reduce((s, x) => s + (x.oi ?? 0), 0);
  const atmStrike = spotLtp && latestSnaps.length
    ? latestSnaps.reduce((best, s) => (Math.abs(s.strike - spotLtp) < Math.abs(best - spotLtp) ? s.strike : best), latestSnaps[0].strike)
    : null;
  const sortedStrikePrices = [...new Set(chainRowsLite.map(x=>x.strike))].sort((a,b)=>a-b);
  const strikeSteps = sortedStrikePrices.slice(1).map((x,i)=>x-sortedStrikePrices[i]).filter(x=>x>0);
  const strikeStep = strikeSteps.length ? Math.min(...strikeSteps) : null;
  const optionsPanel: OptionsPanel = {
    expiry: state.optionExpiry,
    expiryKind: state.optionExpiryKind,
    isExpiryDay: expiries?.isExpiryDay ?? false,
    atmStrike,
    totalCallOi: round(totalCallOi, 0),
    totalPutOi: round(totalPutOi, 0),
    pcr: totalCallOi > 0 ? round(safeDiv(totalPutOi, totalCallOi), 3) : null,
    observationIntervalMs: oiResult.observationIntervalMs,
    cadenceSufficientFor1m: oiResult.cadenceSufficientFor1m,
    topStrikes: chainRowsLite
      .filter((r) => atmStrike === null || strikeStep === null || Math.abs(r.strike - atmStrike) <= strikeStep * 3 + 1e-8)
      .slice(0, 7)
      .map((r) => {
        const cm = oiResult.metrics.find((m) => m.strike === r.strike && m.optionType === "CE");
        const pm = oiResult.metrics.find((m) => m.strike === r.strike && m.optionType === "PE");
        return {
          strike: r.strike,
          callOi: r.call?.oi ?? null,
          putOi: r.put?.oi ?? null,
          callOiChange5m: cm?.change5m ?? null,
          putOiChange5m: pm?.change5m ?? null,
          callOiChange15m: cm?.change15m ?? null,
          putOiChange15m: pm?.change15m ?? null,
          callOiSessionChange: cm?.sessionChange ?? null,
          putOiSessionChange: pm?.sessionChange ?? null,
          callLtp: r.call?.ltp ?? null,
          putLtp: r.put?.ltp ?? null,
          callIv: r.call?.iv ?? null,
          putIv: r.put?.iv ?? null,
        };
      }),
    notes: oiResult.notes,
    available: latestSnaps.length > 0,
    reason: latestSnaps.length === 0 ? "No option-chain snapshot available from Upstox" : null,
  };

  if (controlNow.buyer !== null && controlNow.seller !== null && controlNow.control !== null) {
    state.controlHistory.push({time:now,buyer:controlNow.buyer,seller:controlNow.seller,control:controlNow.control});
    if (state.controlHistory.length>180) state.controlHistory.splice(0,state.controlHistory.length-180);
  }
  const buyerSellerControl = { ...controlNow, history: state.controlHistory };
  const optionFive = classifyOptionPositions(sessionOiSnapshots,5*60_000);
  const optionFifteen = classifyOptionPositions(sessionOiSnapshots,15*60_000);
  const underlyingDirection = spotQuote?.change !== null && spotQuote?.change !== undefined && spotQuote.change > 0 ? "bullish" : spotQuote?.change !== null && spotQuote?.change !== undefined && spotQuote.change < 0 ? "bearish" : "neutral";
  const optionIntelligence = { fiveMinute:optionFive, fifteenMinute:optionFifteen, strikeScores:computeStrikeScores(optionFive,underlyingDirection), methodology:"CE/PE classification compares synchronized premium and OI changes over rolling 5m/15m windows. Premium↑+OI↑ = buying candidate; premium↓+OI↑ = writing candidate; premium↑+OI↓ = short-covering candidate; premium↓+OI↓ = long-unwinding candidate. Greeks, liquidity and underlying context qualify the evidence; aggregate OI cannot identify participant identity." };
  const selectedForTrade = selectLevels(levels,referencePrice);
  const tradeCandidate = buildTradeCandidate({symbol,price:referencePrice,atr:atr5m,direction:(buyerSellerControl.buyer ?? 50)>=(buyerSellerControl.seller ?? 50)?"bullish":"bearish",futures:futuresIntelligence,buyer:buyerSellerControl.buyer,seller:buyerSellerControl.seller,support:selectedForTrade.primarySupport ? levels.find(l=>l.id===selectedForTrade.primarySupport)?.anchor ?? null : null,resistance:selectedForTrade.primaryResistance ? levels.find(l=>l.id===selectedForTrade.primaryResistance)?.anchor ?? null : null,optionRows:optionFive,volumeConfirmed:relativeVolume!==null && relativeVolume>=1});
  const depthQuote = futObs?.quote ?? spotObs?.quote ?? null;
  const marketDepth: EngineOutput["marketDepth"] = depthQuote ? {source:futObs?"futures":"spot",capturedAt:new Date(futObs?.capturedAt ?? spotObs?.capturedAt ?? now).toISOString(),bid:(depthQuote.bidLevels??[]).map(x=>({price:x.price,quantity:x.qty,orders:x.orders??null})),ask:(depthQuote.askLevels??[]).map(x=>({price:x.price,quantity:x.qty,orders:x.orders??null})),imbalance:orderBookImbalance(depthQuote.totalBidQty,depthQuote.totalAskQty),spread:depthQuote.bidLevels?.[0]&&depthQuote.askLevels?.[0]?round(depthQuote.askLevels[0].price-depthQuote.bidLevels[0].price,2):null,status:(depthQuote.bidLevels?.length??0)+(depthQuote.askLevels?.length??0)>0?"available":"unavailable"}:{source:"spot",capturedAt:new Date(now).toISOString(),bid:[],ask:[],imbalance:null,spread:null,status:"unavailable"};
  moduleStatus.push({ module:"Buyer–Seller Control Oscillator", status:buyerSellerControl.coverage >= 50 ? "active" : "degraded", detail:`${buyerSellerControl.scenario} · evidence coverage ${buyerSellerControl.coverage}% · ${buyerSellerControl.event}` });
  modules.push({ module:"Buyer–Seller Control Oscillator", cycle:"10s", cadenceMs:ENGINE_CONFIG.scheduler.evaluationIntervalMs, status:buyerSellerControl.coverage >= 50 ? "active" : "degraded", contributes:"Buyer strength, seller strength, adaptive control line, early-warning and retest state", detail:buyerSellerControl.methodology });

  /* ------------------------------------------ assemble output */
  const spotChange = spotQuote?.change ?? null;
  const output: EngineOutput = {
    instrument: {
      symbol,
      label: underlying.isIndex ? symbol : underlying.spotTradingsymbol,
      spotKey: underlying.spotKey,
      tradingsymbol: underlying.spotTradingsymbol,
      isIndex: underlying.isIndex,
      lotSize: underlying.lotSize,
    },
    generatedAt: new Date(now).toISOString(),
    dataMode,
    tradingSession,
    marketStatus: {
      phase: marketPhase(nowDate),
      istTime: formatIst(nowDate) ?? "",
      istDate: istDateString(nowDate),
      isLiveSession: open,
      lastSessionDate: sessionDates.length ? sessionDates[sessionDates.length - 1] : null,
    },
    spot: spotQuote && spotLtp !== null
      ? {
          ltp: spotLtp,
          change: round(spotChange, 2),
          changePct: spotQuote.prevClose ? round((safeDiv((spotChange ?? 0), spotQuote.prevClose) ?? 0) * 100, 3) : null,
          open: spotQuote.open,
          dayHigh: spotQuote.high,
          dayLow: spotQuote.low,
          prevClose: spotQuote.prevClose,
          sourceTimestamp: spotObs?.sourceTimestamp ? new Date(spotObs.sourceTimestamp).toISOString() : null,
          capturedAt: new Date(spotObs?.capturedAt ?? now).toISOString(),
          freshness: freshnessFromAge(spotObs ? now - (spotObs.sourceTimestamp ?? spotObs.capturedAt) : null, ENGINE_CONFIG.freshness.quoteMaxAgeMs, ENGINE_CONFIG.freshness.quoteMaxAgeMs * 4),
          source: spotQuote.source,
        }
      : null,
    futures: futObs
      ? {
          key: state.futuresKey as string,
          tradingsymbol: state.futuresTradingsymbol as string,
          expiry: state.futuresExpiry as string,
          lotSize: futObs.quote.raw?.market_lot_size ? Number(futObs.quote.raw.market_lot_size) : state.lotSize,
          ltp: futObs.quote.ltp,
          oi: futObs.quote.oi,
          sourceTimestamp: futObs.sourceTimestamp ? new Date(futObs.sourceTimestamp).toISOString() : null,
          capturedAt: new Date(futObs.capturedAt).toISOString(),
          freshness: freshnessFromAge(now - (futObs.sourceTimestamp ?? futObs.capturedAt), ENGINE_CONFIG.freshness.quoteMaxAgeMs, ENGINE_CONFIG.freshness.quoteMaxAgeMs * 4),
        }
      : null,
    futuresDiagnostics: {
      cachedKey: state.futuresKey,
      cachedTradingsymbol: state.futuresTradingsymbol,
      resolutionAttempted: state.futuresResolutionAttempted ?? false,
      resolutionReason: state.futuresResolutionReason ?? null,
      resolutionCounts: state.futuresResolutionCounts ?? null,
      contractInUse: futures?.tradingsymbol ?? state.futuresTradingsymbol ?? null,
    },
    referencePrice: { price: referencePrice, source: referencePriceSource },
    basis: basis
      ? {
          basis: basis.basis,
          smoothedBasis: basis.smoothedBasis,
          basisStdev: basis.basisStdev,
          basisChange: basis.basisChange,
          basisAbnormal: basis.basisAbnormal,
          mappingConfidence: basis.mappingConfidence,
          samples: basis.samples,
          lastTimestampSkewMs: basis.lastTimestampSkewMs,
          notes: basis.notes,
        }
      : null,
    cadence: {
      evaluationIntervalMs: ENGINE_CONFIG.scheduler.evaluationIntervalMs,
      structuralScanMs: ENGINE_CONFIG.scheduler.structuralScanMs,
      recentCandleRefreshMs: ENGINE_CONFIG.scheduler.recentCandleRefreshMs,
      lastStructuralScanAt: state.lastStructuralScanAt ? new Date(state.lastStructuralScanAt).toISOString() : null,
      nextStructuralScanAt:
        state.lastStructuralScanAt !== null
          ? new Date(state.lastStructuralScanAt + ENGINE_CONFIG.scheduler.structuralScanMs).toISOString()
          : null,
      structuralScanSource: state.structuralScanSource,
      lastEvaluationAt: new Date(now).toISOString(),
      nextEvaluationAt: new Date(now + ENGINE_CONFIG.scheduler.evaluationIntervalMs).toISOString(),
      candleBundleFetchedAt: state.candlesFetchedAt ? new Date(state.candlesFetchedAt).toISOString() : null,
    },
    chart: {
      timeframe: "5m" as const,
      baseCandles1m: (v1?.candles ?? []).slice(-10_000).map((c: EngineCandle) => ({ time:c.time,open:c.open,high:c.high,low:c.low,close:c.close,volume:c.volume })),
      formingCandle1m: v1?.formingCandle ? {time:v1.formingCandle.time,open:v1.formingCandle.open,high:v1.formingCandle.high,low:v1.formingCandle.low,close:v1.formingCandle.close,volume:v1.formingCandle.volume} : null,
      candles: (v5?.candles ?? []).slice(-400).map((c: EngineCandle) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume })),
      formingCandle: v5?.formingCandle
        ? {
            time: v5.formingCandle.time,
            open: v5.formingCandle.open,
            high: v5.formingCandle.high,
            low: v5.formingCandle.low,
            close: v5.formingCandle.close,
            volume: v5.formingCandle.volume,
          }
        : null,
      session: (() => {
        const allM5 = v5?.candles ?? [];
        const todayIst = istDateString(nowDate);
        const sessionCandles = allM5.filter((c) => istDateString(new Date(c.time)) === todayIst);
        const latest = allM5.length ? allM5[allM5.length - 1] : null;
        const covered = sessionCandles.length > 0;
        const note = covered
          ? `${sessionCandles.length} completed 5-minute candles for the current IST session (${todayIst}); latest ${new Date((latest as EngineCandle).time).toISOString()}`
          : `No candles yet for the current IST session (${todayIst}). Upstox historical-candle endpoints only return completed sessions, so the current session becomes available through the intraday candle call; the chart is showing the most recent available session (${latest ? istDateString(new Date((latest as EngineCandle).time)) : "none"}) until then.`;
        return {
          date: todayIst,
          candleCount: sessionCandles.length,
          latestCandleAt: latest ? new Date(latest.time).toISOString() : null,
          currentSessionCovered: covered,
          note,
        };
      })(),
      daily: (vd?.candles ?? []).slice(-90).map((c: EngineCandle) => ({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close })),
      overlays: levels.map((l) => ({
        id: l.id,
        label: l.originType.replace(/_/g, " "),
        kind: l.kind,
        price: l.anchor,
        zoneHigh: l.zoneHigh,
        zoneLow: l.zoneLow,
        score: l.score.base,
        coverage: l.score.coverage,
        trend: l.state.trend,
        reaction: l.state.reaction,
        style: "context",
        lifecycle: l.state.lifecycle,
      })),
      profileLines: [
        { label: "POC", price: profile?.poc, style: "solid" },
        { label: "VAH", price: profile?.vah, style: "dashed" },
        { label: "VAL", price: profile?.val, style: "dashed" },
        { label: "VWAP", price: profile?.vwap, style: "dotted" },
      ]
        .filter((x): x is { label: string; price: number; style: string } => x.price !== null)
        .map((x) => ({ label: x.label, price: x.price, style: x.style })),
      mappedFuturesLines: mappedLevels.map((m) => ({ label: `${m.label} (spot-mapped)`, price: m.mappedSpot as number, note: "Projected reference level from futures volume profile mapped with the current basis — not a spot traded-volume level" })),
    },
    levels,
    selection: (() => {
      const sel = selectLevels(levels, referencePrice);
      return {
        ...sel,
        explanation:
          "Slots below/above the last traded price are filled only with qualified price-action candidates. Missing slots are reported as 'No Qualified Level' with the reason — options strikes are never promoted into a structural slot.",
      };
    })(),
    options: optionsPanel,
    buyerSellerControl,
    futuresIntelligence,
    marketDepth,
    optionIntelligence,
    tradeCandidate,
    volume: {
      available: Boolean(profile),
      sourceLabel: profileSourceLabel,
      poc: profile?.poc ?? null,
      vah: profile?.vah ?? null,
      val: profile?.val ?? null,
      hvn: profile?.hvn ?? [],
      lvn: profile?.lvn ?? [],
      vwap: profile?.vwap ?? null,
      vwapStdev: profile?.vwapStdev ?? null,
      bands: profile?.bands ?? { vwapMinus2: null, vwapMinus1: null, vwapPlus1: null, vwapPlus2: null },
      totalVolume: profile?.totalVolume ?? null,
      relativeVolume,
      methodology: profile?.methodology ?? "No session profile available",
      mappedFromFutures: Boolean(state.isIndex && profile),
      mappedLevels,
      mappingValidation,
    },
    heavyweightAlignment,
    dataQuality,
    alerts: [...newAlerts, ...state.alerts].slice(0, 60),
    limitations: [...state.limitations, ...limitations, ...pa.missing.map((m) => ({ code: "pa_gap", detail: m })), ...oiResult.notes.map((n) => ({ code: "oi_cadence", detail: n }))].slice(0, 40),
    candleQuality: [
      { timeframe: "1m", completed: v1?.candles.length ?? 0, duplicatesRemoved: v1?.duplicatesRemoved ?? 0, invalidRemoved: v1?.invalidRemoved ?? 0, missingIntervals: v1?.missingIntervals ?? 0, first: v1?.firstTimestamp ?? null, last: v1?.lastTimestamp ?? null, forming: v1?.formingCandle ? new Date(v1.formingCandle.time).toISOString() : null },
      { timeframe: "5m", completed: v5?.candles.length ?? 0, duplicatesRemoved: v5?.duplicatesRemoved ?? 0, invalidRemoved: v5?.invalidRemoved ?? 0, missingIntervals: v5?.missingIntervals ?? 0, first: v5?.firstTimestamp ?? null, last: v5?.lastTimestamp ?? null, forming: v5?.formingCandle ? new Date(v5.formingCandle.time).toISOString() : null },
      { timeframe: "15m", completed: v15?.candles.length ?? 0, duplicatesRemoved: v15?.duplicatesRemoved ?? 0, invalidRemoved: v15?.invalidRemoved ?? 0, missingIntervals: v15?.missingIntervals ?? 0, first: v15?.firstTimestamp ?? null, last: v15?.lastTimestamp ?? null, forming: v15?.formingCandle ? new Date(v15.formingCandle.time).toISOString() : null },
      { timeframe: "1d", completed: vd?.candles.length ?? 0, duplicatesRemoved: vd?.duplicatesRemoved ?? 0, invalidRemoved: vd?.invalidRemoved ?? 0, missingIntervals: 0, first: vd?.firstTimestamp ?? null, last: vd?.lastTimestamp ?? null, forming: null },
    ],
    api: {
      rateLimit: rateScheduler().status(),
      instrumentMaster: instrumentMasterStatus(),
      counts: apiLedger().counts,
      lastErrors: state.errors.slice(0, 5),
      feed: state.feed,
    },
    moduleStatus,
    modules,
  };

  state.alerts = [...newAlerts, ...state.alerts].slice(0, 100);
  state.lastOutput = output;
  state.lastEvalAt = now;
  state.dataMode = dataMode;
  state.limitations = [...state.limitations].slice(0, 40);

  await persistEngineOutput(symbol, output);
  return output;
}

export function istClockNow(): string {
  const p = istParts(new Date());
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}:${String(p.second).padStart(2, "0")}`;
}
