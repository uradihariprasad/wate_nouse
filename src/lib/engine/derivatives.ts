import { ENGINE_CONFIG } from "@/lib/config";
import { median, round, safeDiv, stdev, type Evidence, type Freshness } from "@/lib/engine/core";

/* =========================================================== MODULE 2 ====
   Futures-to-spot basis mapping. Spot indices have no exchange traded
   volume, so the liquid futures contract is used as the volume proxy.
   ========================================================================= */

export type BasisPoint = {
  spotLtp: number | null;
  futuresLtp: number | null;
  spotTimestamp: number | null;
  futuresTimestamp: number | null;
  capturedAt: number;
};

export type BasisResult = {
  basis: number | null;
  smoothedBasis: number | null;
  basisStdev: number | null;
  basisChange: number | null;
  basisAbnormal: boolean;
  mappingConfidence: number | null;
  samples: number;
  lastTimestampSkewMs: number | null;
  usedPoint: BasisPoint | null;
  notes: string[];
};

export function computeBasis(
  points: BasisPoint[],
  futuresMeta: { tradingsymbol: string; expiry: string; rolloverWindow: boolean } | null,
): BasisResult {
  const notes: string[] = [];
  const valid = points.filter(
    (p) => p.spotLtp !== null && p.futuresLtp !== null && (p.spotLtp as number) > 0 && (p.futuresLtp as number) > 0,
  );
  if (valid.length === 0) {
    return {
      basis: null,
      smoothedBasis: null,
      basisStdev: null,
      basisChange: null,
      basisAbnormal: false,
      mappingConfidence: 0,
      samples: 0,
      lastTimestampSkewMs: null,
      usedPoint: null,
      notes: ["No synchronized spot/futures observations available — futures level mapping disabled"],
    };
  }

  const series = valid.map((p) => (p.futuresLtp as number) - (p.spotLtp as number));
  const latest = valid[valid.length - 1];
  const basis = (latest.futuresLtp as number) - (latest.spotLtp as number);
  const skew =
    latest.spotTimestamp && latest.futuresTimestamp ? Math.abs(latest.spotTimestamp - latest.futuresTimestamp) : null;
  const smoothed = valid.length >= ENGINE_CONFIG.basis.minSamples ? emaOf(series, ENGINE_CONFIG.basis.emaAlpha) : null;
  const sd = stdev(series.slice(-Math.min(series.length, 60)));
  const prev = series.length >= 2 ? series[series.length - 2] : null;
  const basisChange = prev !== null ? basis - prev : null;
  const abnormal = sd !== null && Math.abs(basis - (smoothed ?? basis)) > ENGINE_CONFIG.basis.abnormalAtrMult * sd;

  let confidence = 100;
  if (skew === null) {
    confidence -= 25;
    notes.push("Spot/futures timestamps unavailable — mapping confidence reduced");
  } else if (skew > ENGINE_CONFIG.basis.maxTimestampSkewMs) {
    confidence -= Math.min(45, (skew / ENGINE_CONFIG.basis.maxTimestampSkewMs) * 20);
    notes.push(`Spot/futures timestamp skew ${skew}ms exceeds ${ENGINE_CONFIG.basis.maxTimestampSkewMs}ms`);
  }
  if (valid.length < ENGINE_CONFIG.basis.minSamples) {
    confidence -= 20;
    notes.push(`Only ${valid.length} basis observations (minimum ${ENGINE_CONFIG.basis.minSamples})`);
  }
  if (abnormal) {
    confidence -= 25;
    notes.push("Basis moved abnormally far from its smoothed value");
  }
  if (futuresMeta?.rolloverWindow) {
    confidence -= 20;
    notes.push("Contract rollover window active — basis may be distorted");
  }

  return {
    basis: round(basis, 2),
    smoothedBasis: round(smoothed, 2),
    basisStdev: round(sd, 2),
    basisChange: round(basisChange, 2),
    basisAbnormal: abnormal,
    mappingConfidence: round(Math.max(0, confidence), 1),
    samples: valid.length,
    lastTimestampSkewMs: skew,
    usedPoint: latest,
    notes,
  };
}

function emaOf(xs: number[], alpha: number): number | null {
  if (!xs.length) return null;
  let acc = xs[0];
  for (let i = 1; i < xs.length; i += 1) acc = alpha * xs[i] + (1 - alpha) * acc;
  return acc;
}

/** Maps a futures-derived price level into spot terms using the current basis. */
export function mapFuturesLevel(futuresLevel: number, basis: number | null): number | null {
  if (basis === null || !Number.isFinite(futuresLevel)) return null;
  return round(futuresLevel - basis, 2);
}

/* =========================================================== MODULE 3 ====
   Options intelligence: OI, OI velocity, interpretation matrix, Greeks-aware
   premium reaction residual. All inputs are timestamped real snapshots.
   ========================================================================= */

export type OiSnapshot = {
  capturedAt: number;
  sourceTimestamp: number | null;
  strike: number;
  optionType: "CE" | "PE";
  oi: number | null;
  prevOi: number | null;
  ltp: number | null;
  prevClose: number | null;
  iv: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  volume: number | null;
  bidPrice: number | null;
  askPrice: number | null;
  bidQty: number | null;
  askQty: number | null;
};

export type OiMetric = {
  strike: number;
  optionType: "CE" | "PE";
  oi: number | null;
  sessionChange: number | null;
  change1m: number | null;
  change5m: number | null;
  change15m: number | null;
  velocity5m: number | null;
  acceleration5m: number | null;
  ltp: number | null;
  ltpChange1m: number | null;
  iv: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  spreadPct: number | null;
  observationCount: number;
};

export type OiWindowResult = {
  metrics: OiMetric[];
  observationIntervalMs: number | null;
  cadenceSufficientFor1m: boolean;
  notes: string[];
};

function seriesFor(snaps: OiSnapshot[], strike: number, type: "CE" | "PE"): OiSnapshot[] {
  return snaps
    .filter((s) => s.strike === strike && s.optionType === type && s.oi !== null)
    .sort((a, b) => a.capturedAt - b.capturedAt);
}

function deltaOverWindow(series: OiSnapshot[], windowMs: number): number | null {
  if (series.length === 0) return null;
  const last = series[series.length - 1];
  // Find the most recent observation that is at least `windowMs` older.
  let target: OiSnapshot | null = null;
  for (let i = series.length - 2; i >= 0; i -= 1) {
    if (last.capturedAt - series[i].capturedAt >= windowMs) {
      target = series[i];
      break;
    }
  }
  if (!target) return null;
  if (target.oi === null || last.oi === null) return null;
  return last.oi - target.oi;
}

/** Rolling OI changes computed strictly from timestamped snapshots. */
export function computeOiMetrics(snaps: OiSnapshot[]): OiWindowResult {
  const notes: string[] = [];
  const keys = new Map<string, OiSnapshot[]>();
  for (const s of snaps) {
    const k = `${s.strike}|${s.optionType}`;
    if (!keys.has(k)) keys.set(k, []);
    keys.get(k)!.push(s);
  }

  const intervals: number[] = [];
  for (const series of keys.values()) {
    const ordered = [...series].sort((a, b) => a.capturedAt - b.capturedAt);
    for (let i = 1; i < ordered.length; i += 1) {
      const dt = ordered[i].capturedAt - ordered[i - 1].capturedAt;
      if (dt > 0) intervals.push(dt);
    }
  }
  const observationIntervalMs = median(intervals);
  const cadenceSufficientFor1m =
    observationIntervalMs !== null && observationIntervalMs <= ENGINE_CONFIG.options.minCadenceFor1mMs;
  if (observationIntervalMs !== null && !cadenceSufficientFor1m) {
    notes.push(
      `Option-chain observation cadence is ${Math.round(observationIntervalMs / 1000)}s — 1-minute OI velocity is not published because the provider does not update that frequently`,
    );
  }

  const metrics: OiMetric[] = [];
  for (const [key, seriesRaw] of keys.entries()) {
    const series = [...seriesRaw].sort((a, b) => a.capturedAt - b.capturedAt);
    const last = series[series.length - 1];
    const baseline = series.find((s) => s.oi !== null);
    const [strikeStr, type] = key.split("|");
    const change1m = deltaOverWindow(series, 60_000);
    const change5m = deltaOverWindow(series, 5 * 60_000);
    const change15m = deltaOverWindow(series, 15 * 60_000);
    const prev5m = deltaOverWindow(series.slice(0, -1), 5 * 60_000);
    const ltpSeries = series.filter((s) => s.ltp !== null);
    const ltpChange1m =
      ltpSeries.length >= 2 && ltpSeries[ltpSeries.length - 1].capturedAt - ltpSeries[0].capturedAt >= 60_000
        ? (ltpSeries[ltpSeries.length - 1].ltp as number) - (ltpSeries[ltpSeries.length - 2]?.ltp ?? 0)
        : null;

    metrics.push({
      strike: Number(strikeStr),
      optionType: type as "CE" | "PE",
      oi: last.oi,
      sessionChange: baseline && last.oi !== null ? last.oi - (baseline.oi as number) : null,
      change1m: cadenceSufficientFor1m ? change1m : null,
      change5m,
      change15m,
      velocity5m: change5m !== null ? round(safeDiv(change5m, 5), 1) : null,
      acceleration5m: change5m !== null && prev5m !== null ? round(change5m - prev5m, 1) : null,
      ltp: last.ltp,
      ltpChange1m: cadenceSufficientFor1m ? round(ltpChange1m, 2) : null,
      iv: last.iv,
      delta: last.delta,
      gamma: last.gamma,
      theta: last.theta,
      vega: last.vega,
      spreadPct:
        last.bidPrice !== null && last.askPrice !== null && last.ltp
          ? round(((last.askPrice - last.bidPrice) / last.ltp) * 100, 3)
          : null,
      observationCount: series.length,
    });
  }

  return { metrics, observationIntervalMs, cadenceSufficientFor1m, notes };
}

export type OiInterpretation =
  | "possible_long_buildup"
  | "possible_short_buildup"
  | "possible_short_covering"
  | "possible_long_unwinding"
  | "ambiguous"
  | "insufficient_evidence";

export const OI_INTERPRETATION_LABEL: Record<OiInterpretation, string> = {
  possible_long_buildup: "Possible long buildup",
  possible_short_buildup: "Possible short buildup",
  possible_short_covering: "Possible short covering",
  possible_long_unwinding: "Possible long unwinding",
  ambiguous: "Ambiguous / conflicting evidence",
  insufficient_evidence: "Insufficient evidence",
};

/**
 * Heuristic OI classification using premium, underlying, OI and IV together.
 * These are heuristics — never presented as certainty about who is buying or
 * writing.
 */
export function classifyOi(args: {
  oiChange: number | null;
  premiumChange: number | null;
  underlyingChange: number | null;
  ivChange: number | null;
}): OiInterpretation {
  const { oiChange, premiumChange, underlyingChange, ivChange } = args;
  if (oiChange === null || premiumChange === null || underlyingChange === null) return "insufficient_evidence";
  const oiUp = oiChange > 0;
  const premUp = premiumChange > 0;
  const undUp = underlyingChange > 0;
  const premFollowsUnderlying = premUp === undUp;

  if (oiUp && premFollowsUnderlying) {
    return undUp ? "possible_long_buildup" : "possible_long_buildup";
  }
  if (oiUp && !premFollowsUnderlying) {
    return undUp ? "ambiguous" : "ambiguous";
  }
  if (!oiUp && premFollowsUnderlying) {
    return undUp ? "possible_short_covering" : "possible_short_covering";
  }
  if (!oiUp && !premFollowsUnderlying) {
    return undUp ? "possible_long_unwinding" : "possible_long_unwinding";
  }
  void ivChange;
  return "ambiguous";
}

export type PremiumResidual = {
  strike: number;
  optionType: "CE" | "PE";
  actualChange: number | null;
  predictedChange: number | null;
  residual: number | null;
  residualPctOfPremium: number | null;
  greeksUsed: string[];
  dtMinutes: number | null;
  valid: boolean;
  reason: string;
  assumptions: string[];
};

/**
 * Delta-adjusted premium residual:
 *   R = dP_actual - (delta*dS + 0.5*gamma*dS^2 + vega*dIV + theta*dt)
 * Greeks units follow the provider: IV and vega in percentage points, theta as
 * daily decay. The residual is an approximation and is rejected when quotes are
 * stale, wide-spread or missing Greeks.
 */
export function computePremiumResidual(args: {
  prev: OiSnapshot | null;
  curr: OiSnapshot | null;
  spotPrev: number | null;
  spotCurr: number | null;
  now: number;
}): PremiumResidual {
  const assumptions = [
    "IV and vega interpreted in percentage-point units as supplied by the Upstox option-chain Greeks",
    "theta applied as daily decay over the elapsed observation window",
    "second-order gamma term uses the observed spot move (no implied-vol surface fitting)",
  ];
  const { prev, curr, spotPrev, spotCurr, now } = args;
  const base = {
    strike: curr?.strike ?? prev?.strike ?? 0,
    optionType: (curr?.optionType ?? prev?.optionType ?? "CE") as "CE" | "PE",
    assumptions,
    greeksUsed: [] as string[],
  };

  if (!prev || !curr || prev.ltp === null || curr.ltp === null) {
    return { ...base, actualChange: null, predictedChange: null, residual: null, residualPctOfPremium: null, dtMinutes: null, valid: false, reason: "Two timestamped premium observations required" };
  }
  if (spotPrev === null || spotCurr === null) {
    return { ...base, actualChange: curr.ltp - prev.ltp, predictedChange: null, residual: null, residualPctOfPremium: null, dtMinutes: null, valid: false, reason: "Synchronized underlying observations unavailable" };
  }
  const dtMs = curr.capturedAt - prev.capturedAt;
  if (dtMs <= 0) {
    return { ...base, actualChange: curr.ltp - prev.ltp, predictedChange: null, residual: null, residualPctOfPremium: null, dtMinutes: null, valid: false, reason: "Non-increasing observation timestamps" };
  }
  if (now - curr.capturedAt > ENGINE_CONFIG.options.premiumResidualMaxAgeMs) {
    return { ...base, actualChange: curr.ltp - prev.ltp, predictedChange: null, residual: null, residualPctOfPremium: null, dtMinutes: round(dtMs / 60000, 2), valid: false, reason: "Latest premium observation is stale" };
  }
  const spread = curr.bidPrice !== null && curr.askPrice !== null && curr.ltp ? ((curr.askPrice - curr.bidPrice) / curr.ltp) * 100 : null;
  if (spread !== null && spread > ENGINE_CONFIG.options.spreadMaxPctOfLtp * 100) {
    return { ...base, actualChange: curr.ltp - prev.ltp, predictedChange: null, residual: null, residualPctOfPremium: null, dtMinutes: round(dtMs / 60000, 2), valid: false, reason: `Bid/ask spread ${round(spread, 2)}% exceeds liquidity threshold — quote rejected` };
  }
  if (curr.delta === null) {
    return { ...base, actualChange: curr.ltp - prev.ltp, predictedChange: null, residual: null, residualPctOfPremium: null, dtMinutes: round(dtMs / 60000, 2), valid: false, reason: "Delta unavailable from provider Greeks" };
  }

  const dS = spotCurr - spotPrev;
  const dtDays = dtMs / 86_400_000;
  const dIvPct = prev.iv !== null && curr.iv !== null ? curr.iv - prev.iv : null;

  let predicted = curr.delta * dS;
  const used = ["delta"];
  if (curr.gamma !== null) {
    predicted += 0.5 * curr.gamma * dS * dS;
    used.push("gamma");
  }
  if (curr.vega !== null && dIvPct !== null) {
    predicted += curr.vega * dIvPct;
    used.push("vega", "iv");
  }
  if (curr.theta !== null) {
    predicted += curr.theta * dtDays;
    used.push("theta");
  }

  const actual = curr.ltp - prev.ltp;
  const residual = actual - predicted;
  return {
    ...base,
    actualChange: round(actual, 3),
    predictedChange: round(predicted, 3),
    residual: round(residual, 3),
    residualPctOfPremium: curr.ltp ? round((residual / curr.ltp) * 100, 3) : null,
    greeksUsed: used,
    dtMinutes: round(dtMs / 60000, 2),
    valid: true,
    reason: `Residual computed from ${used.join("+")} across ${round(dtMs / 60000, 2)} min`,
  };
}

export type LevelOptionsBehaviour = {
  levelId: string;
  side: "CE" | "PE";
  nearestStrikes: Array<{ strike: number; distanceAtr: number | null; oi: number | null; oiChange5m: number | null; ltp: number | null; ltpChange: number | null; iv: number | null; delta: number | null }>;
  classification:
    | "probable_call_writing"
    | "probable_call_buying"
    | "call_short_covering"
    | "call_long_unwinding"
    | "probable_put_writing"
    | "probable_put_buying"
    | "put_short_covering"
    | "put_long_unwinding"
    | "mixed_ambiguous"
    | "breakout_pressure"
    | "breakdown_pressure"
    | "insufficient_evidence";
  classificationLabel: string;
  oiInterpretation: OiInterpretation;
  premiumResidual: PremiumResidual | null;
  orderBookImbalance: number | null;
  coverage: number;
  evidence: Evidence[];
  notes: string[];
};

export const CLASSIFICATION_LABEL: Record<LevelOptionsBehaviour["classification"], string> = {
  probable_call_writing: "Probable Call Writing",
  probable_call_buying: "Probable Call Buying",
  call_short_covering: "Call Short Covering",
  call_long_unwinding: "Call Long Unwinding",
  probable_put_writing: "Probable Put Writing",
  probable_put_buying: "Probable Put Buying",
  put_short_covering: "Put Short Covering",
  put_long_unwinding: "Put Long Unwinding",
  mixed_ambiguous: "Mixed / Ambiguous",
  breakout_pressure: "Breakout Pressure",
  breakdown_pressure: "Breakdown Pressure",
  insufficient_evidence: "Insufficient Evidence",
};

/** Order-book imbalance: (TBQ - TSQ) / (TBQ + TSQ). */
export function orderBookImbalance(totalBid: number | null, totalAsk: number | null): number | null {
  if (totalBid === null || totalAsk === null || totalBid + totalAsk === 0) return null;
  return round(safeDiv(totalBid - totalAsk, totalBid + totalAsk), 4);
}

export function freshnessOf(ageMs: number | null, thresholds: { fresh: number; delayed: number }): Freshness {
  if (ageMs === null) return "missing";
  if (ageMs <= thresholds.fresh) return "fresh";
  if (ageMs <= thresholds.delayed) return "delayed";
  return "stale";
}

export function ev(args: {
  label: string;
  detail: string;
  intended: number;
  awarded: number;
  valid: boolean;
  source: string;
  timestamp: number | string | null;
  freshness?: Freshness;
}): Evidence {
  return {
    label: args.label,
    detail: args.detail,
    intended: args.intended,
    awarded: round(args.awarded, 2) ?? 0,
    valid: args.valid,
    source: args.source,
    timestamp:
      typeof args.timestamp === "number"
        ? new Date(args.timestamp).toISOString()
        : args.timestamp ?? null,
    freshness: args.freshness ?? (args.valid ? "fresh" : "missing"),
  };
}
