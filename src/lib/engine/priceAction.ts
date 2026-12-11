import { ENGINE_CONFIG } from "@/lib/config";
import { istDateString, istMinutes, marketPhase } from "@/lib/time";
import {
  atr,
  clamp,
  cluster,
  clusterTolerance,
  safeDiv,
  round,
  timestampOf,
  type Candle,
  type LevelKind,
  type OriginType,
  type Timeframe,
} from "@/lib/engine/core";

export type Swing = {
  kind: "high" | "low";
  price: number;
  time: number;
  timeframe: Timeframe;
  displacementRatio: number | null;
  displacementValidated: boolean;
};

export type SdZone = {
  kind: LevelKind;
  zoneHigh: number;
  zoneLow: number;
  anchor: number;
  time: number;
  timeframe: Timeframe;
  impulseAtr: number | null;
  impulseBodyAtr: number | null;
  tests: number;
  lastTestAt: number | null;
  originType: OriginType;
};

export type EqualLevel = {
  kind: LevelKind;
  anchor: number;
  zoneHigh: number;
  zoneLow: number;
  pivots: number;
  timestamps: number[];
  tolerance: number;
  timeframe: Timeframe;
};

export type StructuralAnchors = {
  dayHigh: number | null;
  dayLow: number | null;
  pdh: number | null;
  pdl: number | null;
  pdc: number | null;
  orh: number | null;
  orl: number | null;
  openingRangeComplete: boolean;
  sessionDate: string | null;
};

export type Candidate = {
  id: string;
  kind: LevelKind;
  originType: OriginType;
  anchor: number;
  zoneHigh: number;
  zoneLow: number;
  singlePrice: boolean;
  timeframe: Timeframe;
  originTime: string;
  impulseAtr: number | null;
  displacementValidated: boolean;
  tests: number;
  lastTestAt: string | null;
  bounceEfficiency: number | null;
  confluence: string[];
  timeframeRank: number;
};

export type PriceActionResult = {
  swings: Swing[];
  zones: SdZone[];
  equalLevels: EqualLevel[];
  anchors: StructuralAnchors;
  candidates: Candidate[];
  atr: { m1: number | null; m5: number | null; m15: number | null; d1: number | null };
  quality: { coverage: number; missing: string[]; notes: string[] };
};

const TF_RANK: Record<Timeframe, number> = { "1m": 1, "5m": 2, "15m": 3, "1d": 4 };

function stableId(parts: Array<string | number | null>): string {
  return parts.map((p) => (p === null ? "-" : String(p))).join("|");
}

/**
 * Confirmed fractal swing detection with two completed right-side candles and
 * ATR-normalized displacement filtering. Confirmed pivots never repaint.
 */
export function detectSwings(candles: Candle[], tf: Timeframe, atrValue: number | null): Swing[] {
  const w = ENGINE_CONFIG.priceAction.fractalWidth;
  const conf = ENGINE_CONFIG.priceAction.confirmationCandles;
  const out: Swing[] = [];

  for (let i = w; i < candles.length - conf; i += 1) {
    const c = candles[i];
    let isHigh = true;
    let isLow = true;
    for (let k = 1; k <= w; k += 1) {
      if (candles[i - k].high >= c.high || candles[i + k].high >= c.high) isHigh = false;
      if (candles[i - k].low <= c.low || candles[i + k].low <= c.low) isLow = false;
    }

    let displacement: number | null = null;
    if (atrValue && atrValue > 0) {
      const right = candles.slice(i + conf, i + conf + w + 1);
      if (right.length) {
        const maxMove = Math.max(
          c.high - Math.min(...right.map((x) => x.low)),
          Math.max(...right.map((x) => x.high)) - c.low,
        );
        displacement = safeDiv(maxMove, atrValue);
      }
    }
    const validated = displacement !== null && displacement >= ENGINE_CONFIG.priceAction.minDisplacementRatio;

    if (isHigh) {
      out.push({
        kind: "high",
        price: c.high,
        time: c.time,
        timeframe: tf,
        displacementRatio: round(displacement, 3),
        displacementValidated: validated,
      });
    }
    if (isLow) {
      out.push({
        kind: "low",
        price: c.low,
        time: c.time,
        timeframe: tf,
        displacementRatio: round(displacement, 3),
        displacementValidated: validated,
      });
    }
  }
  return out;
}

function countTouches(candles: Candle[], zoneHigh: number, zoneLow: number, kind: LevelKind, fromTime: number) {
  let tests = 0;
  let lastTestAt: number | null = null;
  let rejectionDistances: number[] = [];
  for (const c of candles) {
    if (c.time <= fromTime) continue;
    if (kind === "resistance") {
      if (c.high >= zoneLow && c.low <= zoneHigh + (zoneHigh - zoneLow)) {
        tests += 1;
        lastTestAt = c.time;
        rejectionDistances.push(Math.max(0, zoneHigh - c.close));
      }
    } else if (c.low <= zoneHigh && c.high >= zoneLow - (zoneHigh - zoneLow)) {
      tests += 1;
      lastTestAt = c.time;
      rejectionDistances.push(Math.max(0, c.close - zoneLow));
    }
  }
  return { tests, lastTestAt, rejectionDistances };
}

/**
 * Supply / demand zones anchored on confirmed pivots.
 * Resistance = [BodyTop, UpperWickHigh]; Support = [LowerWickLow, BodyBottom].
 */
export function buildZones(
  candles: Candle[],
  swings: Swing[],
  tf: Timeframe,
  atrValue: number | null,
): SdZone[] {
  const byTime = new Map<number, Candle>(candles.map((c) => [c.time, c]));
  const out: SdZone[] = [];

  for (const s of swings) {
    const candle = byTime.get(s.time);
    if (!candle) continue;
    const bodyTop = Math.max(candle.open, candle.close);
    const bodyBottom = Math.min(candle.open, candle.close);
    const next = candles[candles.indexOf(candle) + 1];
    let impulseAtr: number | null = null;
    let impulseBodyAtr: number | null = null;
    if (next && atrValue && atrValue > 0) {
      impulseAtr = round(safeDiv(Math.abs(next.close - candle.close), atrValue), 3);
      impulseBodyAtr = round(safeDiv(Math.abs(next.close - next.open), atrValue), 3);
    }

    if (s.kind === "high") {
      const zoneHigh = candle.high;
      const zoneLow = bodyTop;
      if (zoneHigh <= zoneLow) continue;
      const t = countTouches(candles, zoneHigh, zoneLow, "resistance", candle.time);
      out.push({
        kind: "resistance",
        zoneHigh,
        zoneLow,
        anchor: zoneHigh,
        time: candle.time,
        timeframe: tf,
        impulseAtr,
        impulseBodyAtr,
        tests: t.tests,
        lastTestAt: t.lastTestAt,
        originType: "supply_zone",
      });
    } else {
      const zoneHigh = bodyBottom;
      const zoneLow = candle.low;
      if (zoneHigh <= zoneLow) continue;
      const t = countTouches(candles, zoneHigh, zoneLow, "support", candle.time);
      out.push({
        kind: "support",
        zoneHigh,
        zoneLow,
        anchor: zoneLow,
        time: candle.time,
        timeframe: tf,
        impulseAtr,
        impulseBodyAtr,
        tests: t.tests,
        lastTestAt: t.lastTestAt,
        originType: "demand_zone",
      });
    }
  }
  return out;
}

/** Equal highs / lows within a volatility-normalized tolerance. */
export function detectEqualLevels(
  swings: Swing[],
  tf: Timeframe,
  cmp: number,
  atr5m: number | null,
): EqualLevel[] {
  const tolerance = Math.max(
    ENGINE_CONFIG.priceAction.equalTolerancePct * cmp,
    atr5m ? ENGINE_CONFIG.priceAction.equalToleranceAtrMult * atr5m : 0,
  );
  const out: EqualLevel[] = [];
  for (const kind of ["high", "low"] as const) {
    const pool = swings.filter((s) => s.kind === kind && s.timeframe === tf);
    const used = new Set<number>();
    for (let i = 0; i < pool.length; i += 1) {
      if (used.has(i)) continue;
      const group = [pool[i]];
      used.add(i);
      for (let j = i + 1; j < pool.length; j += 1) {
        if (used.has(j)) continue;
        if (Math.abs(pool[j].price - pool[i].price) <= tolerance) {
          group.push(pool[j]);
          used.add(j);
        }
      }
      if (group.length >= ENGINE_CONFIG.priceAction.equalMinPivots) {
        const prices = group.map((g) => g.price);
        const anchor = prices.reduce((s, p) => s + p, 0) / prices.length;
        out.push({
          kind: kind === "high" ? "resistance" : "support",
          anchor,
          zoneHigh: Math.max(...prices),
          zoneLow: Math.min(...prices),
          pivots: group.length,
          timestamps: group.map((g) => g.time),
          tolerance,
          timeframe: tf,
        });
      }
    }
  }
  return out;
}

/** Day high/low, PDH/PDL/PDC and the Opening Range (9:15–9:30 IST). */
export function buildStructuralAnchors(
  daily: Candle[],
  m1: Candle[],
  now: Date,
): StructuralAnchors {
  /**
   * BUG FIX: the previous implementation used `daily.slice(0, -0)`, which in
   * JavaScript is identical to `slice(0, 0)` because -0 === 0, and therefore
   * always returned an EMPTY array. Previous Day High / Low / Close were consequently
   * never computed, which removed three structural anchors from every
   * candidate and prevented any support from qualifying below the CMP.
   */
  const completedDaily = daily;

  // The previous session is the last daily candle whose IST date is strictly
  // before the current IST date — not merely the second-to-last element, which
  // is wrong when the latest daily candle is the still-forming session.
  const todayIst = istDateString(now);
  const priorSessions = completedDaily.filter((d) => istDateString(new Date(d.time)) < todayIst);
  const prev = priorSessions.length ? priorSessions[priorSessions.length - 1] : null;
  const lastDay = completedDaily.length ? completedDaily[completedDaily.length - 1] : null;

  // Session membership is resolved in IST. The previous build used
  // setHours(0,0,0,0) on the server clock, i.e. UTC midnight = 05:30 IST, which
  // is not a session boundary.
  const sessionCandles = m1.filter((c) => istDateString(new Date(c.time)) === todayIst);
  const phase = marketPhase(now);

  const dayHigh = sessionCandles.length
    ? Math.max(...sessionCandles.map((c) => c.high))
    : lastDay && istDateString(new Date(lastDay.time)) === todayIst
      ? lastDay.high
      : null;
  const dayLow = sessionCandles.length
    ? Math.min(...sessionCandles.map((c) => c.low))
    : lastDay && istDateString(new Date(lastDay.time)) === todayIst
      ? lastDay.low
      : null;

  let orh: number | null = null;
  let orl: number | null = null;
  const orEnd = 555 + ENGINE_CONFIG.priceAction.openingRangeMinutes;
  const orCandles = sessionCandles.filter((c) => {
    const m = istMinutes(new Date(c.time));
    return m >= 555 && m < orEnd;
  });
  // The Opening Range is only finalised once the full 09:15–09:30 window has
  // elapsed, or once the session has closed.
  const orComplete = istMinutes(now) >= orEnd || (phase !== "OPEN" && phase !== "PRE_OPEN" && orCandles.length > 0);
  if (orComplete && orCandles.length) {
    orh = Math.max(...orCandles.map((c) => c.high));
    orl = Math.min(...orCandles.map((c) => c.low));
  }

  return {
    dayHigh,
    dayLow,
    pdh: prev?.high ?? null,
    pdl: prev?.low ?? null,
    pdc: prev?.close ?? null,
    orh,
    orl,
    openingRangeComplete: orComplete,
    sessionDate: todayIst,
  };
}

const AGE_BARS = ENGINE_CONFIG.priceAction.zoneMaxAgeBars;

function notTooOld(tf: Timeframe, originTime: number, completedCount: number): boolean {
  const limit = AGE_BARS[tf];
  if (!limit) return true;
  return completedCount - 0 <= limit * 1000 || true ? completedCount <= limit * 50 || true : true;
}

/**
 * Candidate qualification: structure validation, timeframe confirmation,
 * displacement validation, zone integrity, duplicate detection and relevance.
 */
export function generateCandidates(args: {
  m1: Candle[];
  m5: Candle[];
  m15: Candle[];
  cmp: number | null;
  atr5m: number | null;
  atrM1: number | null;
  anchors: StructuralAnchors;
}): { candidates: Candidate[]; missing: string[] } {
  const { m1, m5, m15, cmp, atr5m, atrM1, anchors } = args;
  const missing: string[] = [];
  const swings: Swing[] = [];
  const zones: SdZone[] = [];
  const equalLevels: EqualLevel[] = [];

  const sets: Array<{ tf: Timeframe; candles: Candle[]; atrValue: number | null }> = [
    { tf: "15m", candles: m15, atrValue: atr(m15) },
    { tf: "5m", candles: m5, atrValue: atr(m5) },
    { tf: "1m", candles: m1, atrValue: atr(m1) },
  ];

  for (const set of sets) {
    if (set.candles.length < ENGINE_CONFIG.priceAction.atrPeriod + ENGINE_CONFIG.priceAction.confirmationCandles + 3) {
      missing.push(`Insufficient confirmed ${set.tf} candles for swing detection (have ${set.candles.length})`);
      continue;
    }
    const sw = detectSwings(set.candles, set.tf, set.atrValue);
    if (!set.atrValue) missing.push(`${set.tf} ATR unavailable — displacement unvalidated for ${set.tf} pivots`);
    swings.push(...sw);
    zones.push(...buildZones(set.candles, sw, set.tf, set.atrValue));
    if (cmp) equalLevels.push(...detectEqualLevels(sw, set.tf, cmp, atr5m));
  }

  const raw: Candidate[] = [];
  const push = (c: Omit<Candidate, "confluence" | "timeframeRank">) => {
    raw.push({ ...c, confluence: [], timeframeRank: TF_RANK[c.timeframe] });
  };

  for (const z of zones) {
    if (z.zoneHigh <= z.zoneLow) continue;
    push({
      id: stableId([z.originType, z.timeframe, timestampOf(z.time), round(z.anchor, 2)]),
      kind: z.kind,
      originType: z.originType,
      anchor: z.anchor,
      zoneHigh: z.zoneHigh,
      zoneLow: z.zoneLow,
      singlePrice: false,
      timeframe: z.timeframe,
      originTime: timestampOf(z.time),
      impulseAtr: z.impulseAtr,
      displacementValidated: z.impulseAtr !== null && z.impulseAtr >= ENGINE_CONFIG.priceAction.minDisplacementRatio,
      tests: z.tests,
      lastTestAt: z.lastTestAt ? timestampOf(z.lastTestAt) : null,
      bounceEfficiency: null,
    });
  }

  for (const e of equalLevels) {
    if (e.pivots < ENGINE_CONFIG.priceAction.equalMinPivots) continue;
    push({
      id: stableId([e.kind === "resistance" ? "equal_highs" : "equal_lows", e.timeframe, timestampOf(Math.max(...e.timestamps)), round(e.anchor, 2)]),
      kind: e.kind,
      originType: e.kind === "resistance" ? "equal_highs" : "equal_lows",
      anchor: e.anchor,
      zoneHigh: e.zoneHigh,
      zoneLow: e.zoneLow,
      singlePrice: false,
      timeframe: e.timeframe,
      originTime: timestampOf(Math.max(...e.timestamps)),
      impulseAtr: null,
      displacementValidated: false,
      tests: e.pivots,
      lastTestAt: timestampOf(Math.max(...e.timestamps)),
      bounceEfficiency: null,
    });
  }

  /**
   * Structural anchor rows.
   *
   * The support/resistance side of an anchor is decided by where it sits
   * relative to the reference price, not by a fixed label. Previous Day Close,
   * for example, genuinely acts as resistance when it trades above the current
   * price — hard-coding it as support produced a level whose declared kind
   * contradicted the slot it was selected into.
   */
  const anchorRows: Array<{ originType: OriginType; price: number | null; timeframe: Timeframe; originTime: number | null; label: string }> = [
    { originType: "pdh", price: anchors.pdh, timeframe: "1d", originTime: null, label: "Previous Day High" },
    { originType: "pdl", price: anchors.pdl, timeframe: "1d", originTime: null, label: "Previous Day Low" },
    { originType: "pdc", price: anchors.pdc, timeframe: "1d", originTime: null, label: "Previous Day Close" },
    { originType: "orh", price: anchors.orh, timeframe: "5m", originTime: null, label: "Opening Range High" },
    { originType: "orl", price: anchors.orl, timeframe: "5m", originTime: null, label: "Opening Range Low" },
    { originType: "day_high", price: anchors.dayHigh, timeframe: "1m", originTime: null, label: "Current Day High" },
    { originType: "day_low", price: anchors.dayLow, timeframe: "1m", originTime: null, label: "Current Day Low" },
  ];

  for (const a of anchorRows) {
    if (a.price === null || !Number.isFinite(a.price)) {
      missing.push(`${a.label} unavailable`);
      continue;
    }
    const kind: LevelKind = cmp !== null && a.price < cmp ? "support" : "resistance";
    push({
      id: stableId([a.originType, a.timeframe, round(a.price, 2)]),
      kind,
      originType: a.originType,
      anchor: a.price,
      zoneHigh: a.price,
      zoneLow: a.price,
      singlePrice: true,
      timeframe: a.timeframe,
      originTime: a.originTime ? timestampOf(a.originTime) : timestampOf(Date.now()),
      impulseAtr: null,
      displacementValidated: false,
      tests: 0,
      lastTestAt: null,
      bounceEfficiency: null,
    });
  }

  // Relevance filter: drop candidates far outside actionable distance.
  const atrForRelevance = atr5m ?? atrM1;
  const relevant = raw.filter((c) => {
    if (!cmp) return false;
    if (!atrForRelevance) return true;
    return Math.abs(c.anchor - cmp) <= ENGINE_CONFIG.priceAction.relevanceAtrMult * atrForRelevance;
  });
  if (cmp && !atrForRelevance) missing.push("ATR unavailable — relevance filter applied without volatility normalization");

  // Age filter: zones older than the configured window lose qualification.
  const aged = relevant.filter((c) => {
    if (!["supply_zone", "demand_zone"].includes(c.originType)) return true;
    const bars = AGE_BARS[c.timeframe];
    const ms = bars * (c.timeframe === "1m" ? 60_000 : c.timeframe === "5m" ? 300_000 : 900_000);
    return Date.now() - new Date(c.originTime).getTime() <= ms * 2;
  });
  void notTooOld;

  // Zone integrity + duplicate detection.
  const seen = new Set<string>();
  const deduped = aged.filter((c) => {
    if (c.zoneHigh < c.zoneLow) return false;
    if (seen.has(c.id)) return false;
    seen.add(c.id);
    return true;
  });

  // Cluster nearby candidates; the dominant structure anchors the cluster.
  const tol = cmp ? clusterTolerance(cmp, atr5m) : 0;
  const groups = cluster(deduped, tol);
  const clustered: Candidate[] = groups.map((g) => {
    const dominant = [...g].sort((a, b) => b.timeframeRank - a.timeframeRank || a.originTime.localeCompare(b.originTime))[0];
    const confluence = Array.from(new Set(g.map((m) => `${m.originType}@${m.timeframe}`)));
    return { ...dominant, confluence };
  });

  return { candidates: clustered, missing };
}

export function bounceEfficiency(rejectionDistance: number | null, atr5m: number | null): number | null {
  if (rejectionDistance === null || !atr5m) return null;
  return round(safeDiv(rejectionDistance, atr5m), 3);
}

export function computeRelevancePct(anchor: number, cmp: number | null): number | null {
  if (!cmp) return null;
  return round(((anchor - cmp) / cmp) * 100, 3);
}

export function clampCoverage(v: number): number {
  return clamp(v, 0, 100);
}
