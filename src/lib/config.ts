/**
 * Central research-parameter registry.
 * Every number below is an explicit, documented initial parameter (not a
 * claimed optimum) and is exposed in engine output so results are auditable.
 */

export const ENGINE_CONFIG = {
  /** ---------------------------------------------------------------- rates */
  rate: {
    /** Shared REST budget (Upstox documented limits are far higher; we stay conservative). */
    requestsPerSecond: 8,
    requestsPerMinute: 240,
    /** Option-chain snapshots are the heaviest endpoint — hard throttle. */
    optionChainMinIntervalMs: 4000,
    optionChainRefreshMs: 15000,
    quotesRefreshMs: 2500,
    candlesRefreshMs: 60000,
    maxRetries: 4,
    backoffBaseMs: 400,
    backoffCapMs: 8000,
    instrumentMasterTtlMs: 6 * 60 * 60 * 1000,
  },

  /**
   * --------------------------------------------------------- engine cycle
   * Two deliberately separate cycles:
   *   • evaluationIntervalMs — scores, pillars, trend, state, level selection.
   *     Runs every 10 seconds in every market condition. The previous build
   *     silently degraded this to 60 seconds when the market was closed, which
   *     made the panels appear frozen.
   *   • structuralScanMs — the expensive structural pass: full multi-timeframe
   *     historical bundle, swing/zone regeneration, volume profile rebuild.
   *     Runs every 10 minutes. Structural coordinates never move on a 10-second
   *     cadence (spec 15.3).
   *   • recentCandleRefreshMs — a single intraday 1-minute REST call that keeps
   *     the chart and reaction evidence current between structural scans. Set to
   *     the same 10 s as the evaluation cycle so live market data is fetched on
   *     every cycle.
   */
  scheduler: {
    evaluationIntervalMs: 10_000,
    structuralScanMs: 600_000,
    /** Live intraday data is pulled from Upstox every 10 s, matching the evaluation cycle. */
    recentCandleRefreshMs: 10_000,
    historyDays: 20,
    candleRefreshMs: 30_000,
  },

  /** ------------------------------------------------- module 1: price action */
  priceAction: {
    /** ATR-normalized displacement required for a valid confirmed swing. */
    minDisplacementRatio: 0.6,
    /** Completed right-side candles required to confirm a fractal pivot. */
    confirmationCandles: 2,
    fractalWidth: 2,
    atrPeriod: 14,
    equalTolerancePct: 0.0008, // 0.08% of CMP
    equalToleranceAtrMult: 0.15, // or 0.15 * ATR(5m)
    equalMinPivots: 2,
    impulseBodyAtrMult: 0.55,
    zoneMaxAgeBars: { "1m": 240, "5m": 120, "15m": 80, "1d": 120 },
    openingRangeMinutes: 15,
    /** Cluster tolerance: max(0.10% CMP, 0.35 * ATR5m) */
    clusterPct: 0.001,
    clusterAtrMult: 0.35,
    /** Candidate must be within this ATR distance of CMP to stay relevant. */
    relevanceAtrMult: 12,
  },

  /** ------------------------------------ module 2: futures-to-spot mapping */
  basis: {
    /** Max acceptable timestamp skew (ms) between spot and futures observations. */
    maxTimestampSkewMs: 5000,
    maxAgeMs: 12_000,
    /** |basis| beyond this many ATR(1d) units is treated as abnormal. */
    abnormalAtrMult: 6,
    emaAlpha: 0.25,
    minSamples: 5,
  },

  /** ---------------------------------------------- module 3: options intel */
  options: {
    strikesAroundAtm: 10,
    /** Max age of an option-chain snapshot before it may not be scored. */
    chainMaxAgeMs: 90_000,
    oiVelocityWindowsMin: [1, 5, 15] as [number, number, number],
    /** Provider OI cadence below this is treated as too coarse for 1m velocity. */
    minCadenceFor1mMs: 60_000,
    premiumResidualMaxAgeMs: 120_000,
    spreadMaxPctOfLtp: 0.02,
  },

  /** --------------------------------------- module 4: volume / absorption */
  volume: {
    valueAreaPct: 0.7,
    binCount: 120,
    hvnQuantile: 0.75,
    lvnQuantile: 0.3,
    absorptionRvThreshold: 1.6,
    absorptionMaxDisplacementAtr: 0.55,
    sessionStart: "09:15",
    sessionEnd: "15:30",
  },

  /** ------------------------------------------------------ module 5: score */
  score: {
    paMax: 25,
    optionsMax: 20,
    volumeMax: 10,
    reactionMax: 10,
    buyerSellerMax: 25,
    futuresMax: 10,
    /** Hysteresis for strength trend. */
    trendDelta: 4,
    trendPersistence: 3,
    minCoverageForConfident: 70,
    provisionalCoverage: 45,
  },

  /** --------------------------------------- module 6: state machine / flips */
  state: {
    /** Completed-candle penetration beyond zone, ATR-normalized, for a break. */
    breakPenetrationAtr: 0.35,
    sweepMinAtr: 0.25,
    sweepMaxAtr: 2.5,
    retestFollowThroughAtr: 0.3,
  },

  /** ------------------------------------------ module 7: data freshness */
  freshness: {
    quoteMaxAgeMs: 8000,
    candleMaxAgeMs: { "1m": 5 * 60_000, "5m": 10 * 60_000, "15m": 20 * 60_000, "1d": 40 * 60_000 },
    depthMaxAgeMs: 15_000,
  },
} as const;

export const INSTRUMENT_UNIVERSE = [
  { symbol: "NIFTY 50", label: "NIFTY 50", short: "NIFTY", index: true },
  { symbol: "SENSEX", label: "SENSEX", short: "SENSEX", index: true },
  { symbol: "NIFTY BANK", label: "BANKNIFTY", short: "BANKNIFTY", index: true },
] as const;

/** Default F&O stock shortlist (resolved live from the instrument master). */
export const DEFAULT_STOCKS = [
  "RELIANCE",
  "HDFCBANK",
  "ICICIBANK",
  "SBIN",
  "INFY",
  "TCS",
  "AXISBANK",
  "ITC",
  "LT",
  "BHARTIARTL",
  "TATAMOTORS",
  "MARUTI",
] as const;
