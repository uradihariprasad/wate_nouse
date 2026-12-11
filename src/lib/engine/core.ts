import { ENGINE_CONFIG } from "@/lib/config";
import type { Candle as RawCandleType } from "@/lib/upstox/marketData";

export type Candle = RawCandleType;

/* ------------------------------------------------------------------ types */

export type Freshness = "fresh" | "delayed" | "stale" | "missing" | "invalid";
export type Timeframe = "1m" | "5m" | "15m" | "1d";
export type LevelKind = "support" | "resistance";

export type OriginType =
  | "swing_high"
  | "swing_low"
  | "supply_zone"
  | "demand_zone"
  | "equal_highs"
  | "equal_lows"
  | "pdh"
  | "pdl"
  | "pdc"
  | "orh"
  | "orl"
  | "day_high"
  | "day_low";

export type Lifecycle =
  | "candidate"
  | "qualified"
  | "active"
  | "tested"
  | "strengthening"
  | "weakening"
  | "broken"
  | "role_reversed"
  | "expired";

export type StrengthTrend = "strengthening" | "weakening" | "stable" | "insufficient_evidence";

export type ReactionClass =
  | "bullish_rejection"
  | "bearish_rejection"
  | "breakout_pressure"
  | "breakdown_pressure"
  | "price_acceptance"
  | "no_confirmed_reaction";

export type Evidence = {
  label: string;
  detail: string;
  /** Intended weight (points) the pillar wanted to award for this evidence. */
  intended: number;
  awarded: number;
  valid: boolean;
  source: string;
  timestamp: string | null;
  freshness: Freshness;
};

export type PillarResult = {
  key: "pa" | "options" | "volume" | "reaction" | "buyerSeller" | "futures";
  label: string;
  max: number;
  awarded: number;
  intended: number;
  coverage: number;
  evidence: Evidence[];
  missing: string[];
};

export type LevelScore = {
  base: number;
  pillars: { pa: PillarResult; options: PillarResult; volume: PillarResult; reaction: PillarResult; buyerSeller: PillarResult; futures: PillarResult };
  coverage: number;
  provisional: boolean;
  insufficient: boolean;
  method: string;
};

export type LevelState = {
  lifecycle: Lifecycle;
  trend: StrengthTrend;
  reaction: ReactionClass;
  broken: boolean;
  roleReversed: boolean;
  flippedFrom: LevelKind | null;
  flipAt: string | null;
};

export type Level = {
  id: string;
  kind: LevelKind;
  originType: OriginType;
  anchor: number;
  zoneHigh: number;
  zoneLow: number;
  mid: number;
  timeframe: Timeframe;
  originTime: string;
  impulseAtr: number | null;
  tests: number;
  lastTestAt: string | null;
  bounceEfficiency: number | null;
  confluence: string[];
  score: LevelScore;
  state: LevelState;
  history: Array<{ at: string; score: number; coverage: number }>;
  reason: string;
  distanceFromCmpPct: number | null;
};

export type DataQualityReport = {
  overallCoverage: number | null;
  priceActionQuality: { coverage: number | null; freshness: Freshness; detail: string };
  optionsQuality: { coverage: number | null; freshness: Freshness; detail: string };
  futuresQuality: { coverage: number | null; freshness: Freshness; detail: string };
  mappingQuality: { coverage: number | null; freshness: Freshness; detail: string };
  checks: Array<{ name: string; status: "pass" | "warn" | "fail"; detail: string }>;
};

export type Alert = {
  id: string;
  at: string;
  severity: "info" | "warn" | "critical";
  category: string;
  title: string;
  message: string;
  evidence: string[];
  dedupeKey: string;
};

export type Limitation = { code: string; detail: string };

export type MarketStatus = {
  phase: "PRE_OPEN" | "OPEN" | "CLOSING" | "CLOSED" | "WEEKEND";
  istTime: string;
  istDate: string;
  isLiveSession: boolean;
};

/* ------------------------------------------------------------------- math */

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function safeDiv(a: number, b: number): number | null {
  if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return null;
  const r = a / b;
  return Number.isFinite(r) ? r : null;
}

export function mean(xs: number[]): number | null {
  if (xs.length === 0) return null;
  return xs.reduce((s, x) => s + x, 0) / xs.length;
}

export function stdev(xs: number[]): number | null {
  if (xs.length < 2) return null;
  const m = mean(xs) as number;
  return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / (xs.length - 1));
}

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function quantile(xs: number[], q: number): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return s[base + 1] !== undefined ? s[base] + rest * (s[base + 1] - s[base]) : s[base];
}

/** Wilder ATR over completed candles. */
export function atr(candles: Candle[], period: number = ENGINE_CONFIG.priceAction.atrPeriod): number | null {
  if (candles.length < period + 1) return null;
  let sum = 0;
  for (let i = candles.length - period; i < candles.length; i += 1) {
    const c = candles[i];
    const p = candles[i - 1];
    sum += Math.max(c.high - c.low, Math.abs(c.high - p.close), Math.abs(c.low - p.close));
  }
  return sum / period;
}

export function ema(xs: number[], alpha: number): number | null {
  if (xs.length === 0) return null;
  let acc = xs[0];
  for (let i = 1; i < xs.length; i += 1) acc = alpha * xs[i] + (1 - alpha) * acc;
  return acc;
}

export function round(v: number | null | undefined, dp = 2): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** dp;
  return Math.round(v * f) / f;
}

/* ------------------------------------------------------- candle validation */

export type CandleValidation = {
  candles: Candle[];
  formingCandle: Candle | null;
  completedCandles: Candle[];
  duplicatesRemoved: number;
  invalidRemoved: number;
  missingIntervals: number;
  expectedIntervals: number;
  firstTimestamp: string | null;
  lastTimestamp: string | null;
  warnings: string[];
};

const TF_MS: Record<Timeframe, number> = { "1m": 60_000, "5m": 300_000, "15m": 900_000, "1d": 86_400_000 };

export function timeframeMs(tf: Timeframe): number {
  return TF_MS[tf];
}

/**
 * Validates candles: chronological ordering, duplicate suppression, OHLC
 * relationship checks and missing-interval accounting. The last candle is
 * separated out as live-forming and is never treated as a completed candle.
 */
export function validateCandles(input: Candle[], tf: Timeframe, now = Date.now()): CandleValidation {
  const ms = timeframeMs(tf);
  const sorted = [...input].sort((a, b) => a.time - b.time);
  const byTime = new Map<number, Candle>();
  let duplicatesRemoved = 0;
  let invalidRemoved = 0;
  const warnings: string[] = [];

  for (const c of sorted) {
    const okShape = c.high >= Math.max(c.open, c.close) && c.low <= Math.min(c.open, c.close) && c.high >= c.low && c.close > 0;
    if (!okShape) {
      invalidRemoved += 1;
      continue;
    }
    if (byTime.has(c.time)) {
      duplicatesRemoved += 1;
      const prev = byTime.get(c.time) as Candle;
      byTime.set(c.time, prev.volume > c.volume ? prev : c);
      continue;
    }
    byTime.set(c.time, c);
  }

  const ordered = Array.from(byTime.values()).sort((a, b) => a.time - b.time);

  // Gap accounting within observed range only (never invents missing candles).
  let missingIntervals = 0;
  let expectedIntervals = 0;
  for (let i = 1; i < ordered.length; i += 1) {
    const delta = ordered[i].time - ordered[i - 1].time;
    if (tf === "1d") continue;
    if (delta > ms && delta <= 24 * 3600_000) {
      const steps = Math.floor(delta / ms) - 1;
      if (steps > 0) {
        missingIntervals += steps;
        if (steps > 3) warnings.push(`${steps} missing ${tf} intervals detected near ${new Date(ordered[i].time).toISOString()}`);
      }
    }
  }
  expectedIntervals = Math.max(0, ordered.length - 1 + missingIntervals);

  const last = ordered.length ? ordered[ordered.length - 1] : null;
  const forming = last && now - last.time < ms * 1.5 && tf !== "1d" ? last : null;
  const completed = forming ? ordered.slice(0, -1) : ordered;

  return {
    candles: completed,
    formingCandle: forming,
    completedCandles: completed,
    duplicatesRemoved,
    invalidRemoved,
    missingIntervals,
    expectedIntervals,
    firstTimestamp: completed.length ? new Date(completed[0].time).toISOString() : null,
    lastTimestamp: completed.length ? new Date(completed[completed.length - 1].time).toISOString() : null,
    warnings: Array.from(new Set(warnings)),
  };
}

/* ------------------------------------------------------------- clustering */

export type Clusterable = { anchor: number; atr?: number | null };

export function clusterTolerance(cmp: number, atr5m: number | null): number {
  const pct = ENGINE_CONFIG.priceAction.clusterPct * cmp;
  const atrPart = atr5m ? ENGINE_CONFIG.priceAction.clusterAtrMult * atr5m : 0;
  return Math.max(pct, atrPart, 0.0001 * cmp);
}

/**
 * Groups candidates that are within the ATR/percentage tolerance of each other
 * so correlated signals are not counted as independent confluence.
 */
export function cluster<T extends Clusterable>(items: T[], tolerance: number): T[][] {
  const sorted = [...items].sort((a, b) => a.anchor - b.anchor);
  const groups: T[][] = [];
  for (const item of sorted) {
    const last = groups[groups.length - 1];
    if (last) {
      const ref = last[0].anchor;
      if (Math.abs(item.anchor - ref) <= tolerance) {
        last.push(item);
        continue;
      }
    }
    groups.push([item]);
  }
  return groups;
}

export function pctChange(a: number, b: number): number | null {
  if (!b) return null;
  return ((a - b) / b) * 100;
}

export function timestampOf(ms: number): string {
  return new Date(ms).toISOString();
}
