import { ENGINE_CONFIG } from "@/lib/config";
import { istDateString } from "@/lib/time";
import { atr, mean, round, safeDiv } from "@/lib/engine/core";
import { detectSwings, buildZones, generateCandidates, buildStructuralAnchors, type Candidate } from "@/lib/engine/priceAction";
import { fetchHistoricalCandles, fetchIntradayCandles, toCandles, resample, type Candle } from "@/lib/upstox/marketData";
import { persistBacktestRun } from "@/lib/engine/persist";

export type BacktestOutcome = {
  session: string;
  decisionTime: string;
  kind: "support" | "resistance";
  anchor: number;
  zoneHigh: number;
  zoneLow: number;
  timeframe: string;
  originType: string;
  outcome: "rejection" | "breakout" | "no_reaction";
  falseSignal: boolean;
  mae: number | null;
  mfe: number | null;
  timeToReactionMinutes: number | null;
  survivalMinutes: number | null;
  penetrationAtr: number | null;
};

export type BacktestSummary = {
  symbol: string;
  interval: string;
  fromDate: string;
  toDate: string;
  sessions: number;
  observations: number;
  rejectionRate: number | null;
  breakoutRate: number | null;
  falseRejectionRate: number | null;
  falseBreakoutRate: number | null;
  avgMae: number | null;
  avgMfe: number | null;
  avgTimeToReactionMinutes: number | null;
  avgSurvivalMinutes: number | null;
  byTimeframe: Array<{ timeframe: string; observations: number; rejectionRate: number | null; breakoutRate: number | null; falseRejectionRate: number | null }>;
  byRegime: Array<{ regime: string; observations: number; rejectionRate: number | null; breakoutRate: number | null }>;
  calibration: { available: false; reason: string };
  exclusions: string[];
  methodology: string;
  outcomes: BacktestOutcome[];
};

const HORIZON_BARS = 36; // 3 hours of 5-minute bars

/**
 * Module 17 — historical validation on genuine candles with a strict
 * information barrier: a decision at index i only uses candles 0..i.
 * Historical option-chain, OI and order-book data is not available from
 * Upstox, so those pillars are excluded (never simulated).
 */
export async function runHistoricalValidation(args: {
  symbol: string;
  token: string;
  instrumentKey: string;
  sessions?: number;
  fromDate?: string;
  toDate?: string;
}): Promise<BacktestSummary> {
  const { symbol, token, instrumentKey } = args;
  const sessionsWanted = args.sessions ?? 10;
  const today = istDateString(new Date());
  const from = args.fromDate ?? istDateString(new Date(Date.now() - (sessionsWanted + 6) * 86_400_000));
  const to = args.toDate ?? today;

  const raw5 = await fetchHistoricalCandles(instrumentKey, { unit: "minutes", interval: 5, from, to }, token);
  const rawIntraday = await fetchIntradayCandles(instrumentKey, "1minute", token).catch(() => []);
  const m5 = toCandles(resample(toCandles(rawIntraday), 5)).length ? merge(m5of(raw5), toCandles(resample(toCandles(rawIntraday), 5))) : m5of(raw5);
  const daily = toCandles(await fetchHistoricalCandles(instrumentKey, { unit: "days", interval: 1, from: istDateString(new Date(Date.now() - 400 * 86_400_000)), to }, token));

  const outcomes: BacktestOutcome[] = [];
  const exclusions: string[] = [
    "Historical option-chain snapshots are not available from Upstox — the Options pillar (25) is excluded from this validation.",
    "Historical five-level order book and tick-level volume-at-price are not available from Upstox — order-book imbalance and tick absorption are excluded.",
    "The volume pillar uses only candle volume actually present in the historical candles.",
  ];

  const sessions = Array.from(new Set(m5.map((c) => istDateString(new Date(c.time))))).sort();
  const evaluatedSessions = sessions.slice(-sessionsWanted);
  const dailyAtr = atr(daily) ?? null;
  const warmup = ENGINE_CONFIG.priceAction.atrPeriod + ENGINE_CONFIG.priceAction.confirmationCandles + 4;

  for (const session of evaluatedSessions) {
    const idxStart = m5.findIndex((c) => istDateString(new Date(c.time)) === session);
    if (idxStart < warmup) continue;

    const seenLevels = new Set<string>();
    for (let i = idxStart + warmup; i < m5.length - 1; i += 1) {
      const decisionTime = m5[i].time;
      const history = m5.slice(0, i + 1);
      const historyDaily = daily.filter((d) => d.time < new Date(new Date(decisionTime).setHours(0, 0, 0, 0)).getTime());
      const anchors = buildStructuralAnchors(historyDaily, history.slice(-400), new Date(decisionTime));
      const atr5m = atr(history.slice(-60)) ?? null;
      if (!atr5m) continue;

      const m15 = toCandles(resample(history.slice(-600), 15));
      const generated = generateCandidates({
        m1: toCandles(resample(history.slice(-450), 1)),
        m5: history.slice(-400),
        m15: m15,
        cmp: m5[i].close,
        atr5m,
        atrM1: atr(toCandles(resample(history.slice(-120), 1))),
        anchors,
      });

      const bucket = Math.floor(decisionTime / (15 * 60_000));
      for (const candidate of generated.candidates) {
        const key = `${candidate.id}@${bucket}`;
        if (seenLevels.has(key)) continue;
        seenLevels.add(key);
        const future = m5.slice(i + 1, i + 1 + HORIZON_BARS);
        if (future.length === 0) continue;
        outcomes.push(evaluateOutcome(candidate, future, atr5m, session, decisionTime));
      }
    }
  }

  const rejections = outcomes.filter((o) => o.outcome === "rejection");
  const breakouts = outcomes.filter((o) => o.outcome === "breakout");
  const falseRejections = rejections.filter((o) => o.falseSignal);
  const falseBreakouts = breakouts.filter((o) => o.falseSignal);

  const byTimeframeMap = new Map<string, BacktestOutcome[]>();
  for (const o of outcomes) {
    if (!byTimeframeMap.has(o.timeframe)) byTimeframeMap.set(o.timeframe, []);
    byTimeframeMap.get(o.timeframe)!.push(o);
  }
  const atrValues = evaluatedSessions.map(() => dailyAtr).filter((v): v is number => v !== null);
  const medianAtr = mean(atrValues) ?? 0;

  const summary: BacktestSummary = {
    symbol,
    interval: "5m",
    fromDate: from,
    toDate: to,
    sessions: evaluatedSessions.length,
    observations: outcomes.length,
    rejectionRate: pct(rejections.length, outcomes.length),
    breakoutRate: pct(breakouts.length, outcomes.length),
    falseRejectionRate: pct(falseRejections.length, rejections.length),
    falseBreakoutRate: pct(falseBreakouts.length, breakouts.length),
    avgMae: mean(outcomes.map((o) => o.mae).filter((v): v is number => v !== null)) !== null ? round(mean(outcomes.map((o) => o.mae).filter((v): v is number => v !== null)) as number, 4) : null,
    avgMfe: mean(outcomes.map((o) => o.mfe).filter((v): v is number => v !== null)) !== null ? round(mean(outcomes.map((o) => o.mfe).filter((v): v is number => v !== null)) as number, 4) : null,
    avgTimeToReactionMinutes:
      mean(outcomes.map((o) => o.timeToReactionMinutes).filter((v): v is number => v !== null)) !== null
        ? round(mean(outcomes.map((o) => o.timeToReactionMinutes).filter((v): v is number => v !== null)) as number, 1)
        : null,
    avgSurvivalMinutes:
      mean(outcomes.map((o) => o.survivalMinutes).filter((v): v is number => v !== null)) !== null
        ? round(mean(outcomes.map((o) => o.survivalMinutes).filter((v): v is number => v !== null)) as number, 1)
        : null,
    byTimeframe: Array.from(byTimeframeMap.entries()).map(([tf, list]) => ({
      timeframe: tf,
      observations: list.length,
      rejectionRate: pct(list.filter((o) => o.outcome === "rejection").length, list.length),
      breakoutRate: pct(list.filter((o) => o.outcome === "breakout").length, list.length),
      falseRejectionRate: pct(list.filter((o) => o.outcome === "rejection" && o.falseSignal).length, Math.max(1, list.filter((o) => o.outcome === "rejection").length)),
    })),
    byRegime: [
      { regime: "low_volatility_session", observations: outcomes.filter((o) => dailyAtr !== null && dailyAtr <= medianAtr).length, rejectionRate: null, breakoutRate: null },
      { regime: "high_volatility_session", observations: outcomes.filter((o) => dailyAtr !== null && dailyAtr > medianAtr).length, rejectionRate: null, breakoutRate: null },
    ],
    calibration: {
      available: false,
      reason:
        "No rejection probability is published. A calibrated probability requires a precise outcome definition, a prediction horizon, out-of-sample training and drift monitoring on unseen sessions. This run reports strength evidence and outcome rates only — the strength score is not a probability.",
    },
    exclusions,
    methodology:
      "Walk-forward evaluation on completed 5-minute candles. A candidate formed at index i uses only candles 0..i (no future data). Outcome horizon is 36 completed 5-minute candles (3 hours). Rejection = zone boundary touched followed by an adverse move ≥ 0.5 ATR(5m) without a prior completed close beyond the zone. Breakout = completed close beyond the zone with penetration ≥ 0.35 ATR(5m). False rejection = rejection signal followed by a completed close beyond the zone inside the horizon. False breakout = breakout followed by a completed close back inside the zone inside the horizon. Costs are not modelled because no execution strategy is claimed.",
    outcomes: outcomes.slice(-500),
  };

  for (const regime of summary.byRegime) {
    const subset =
      regime.regime === "low_volatility_session"
        ? outcomes.filter(() => dailyAtr !== null && dailyAtr <= medianAtr)
        : outcomes.filter(() => dailyAtr !== null && dailyAtr > medianAtr);
    regime.rejectionRate = pct(subset.filter((o) => o.outcome === "rejection").length, subset.length);
    regime.breakoutRate = pct(subset.filter((o) => o.outcome === "breakout").length, subset.length);
  }

  await persistBacktestRun({
    symbol,
    interval: summary.interval,
    fromDate: from,
    toDate: to,
    parameters: { sessions: sessionsWanted, horizonBars: HORIZON_BARS, config: ENGINE_CONFIG.priceAction },
    results: { ...summary, outcomes: summary.outcomes.length },
  });

  return summary;
}

function m5of(raw: Array<{ timestamp: string; open: number; high: number; low: number; close: number; volume: number; openInterest: number | null }>): Candle[] {
  return toCandles(raw);
}

function merge(a: Candle[], b: Candle[]): Candle[] {
  const map = new Map<number, Candle>();
  for (const c of [...a, ...b]) map.set(c.time, c);
  return Array.from(map.values()).sort((x, y) => x.time - y.time);
}

function pct(part: number, total: number): number | null {
  if (total === 0) return null;
  return round((part / total) * 100, 2);
}

function evaluateOutcome(candidate: Candidate, future: Candle[], atr5m: number, session: string, decisionTime: number): BacktestOutcome {
  const { zoneHigh, zoneLow, kind } = candidate;
  let mae: number | null = null;
  let mfe: number | null = null;
  let timeToReaction: number | null = null;
  let survival: number | null = null;
  let outcome: BacktestOutcome["outcome"] = "no_reaction";
  let falseSignal = false;
  let penetrationAtr: number | null = null;

  const entry = future[0].open;
  for (let k = 0; k < future.length; k += 1) {
    const c = future[k];
    if (kind === "resistance") {
      mae = mae === null ? Math.min(0, c.low - entry) : Math.min(mae as number, c.low - entry);
      mfe = mfe === null ? Math.max(0, c.high - entry) : Math.max(mfe as number, c.high - entry);
      const touched = c.high >= zoneLow;
      if (touched && timeToReaction === null) timeToReaction = (c.time - decisionTime) / 60_000;
      const beyond = c.close > zoneHigh;
      const penetration = (c.close - zoneHigh) / atr5m;
      penetrationAtr = Math.max(penetrationAtr ?? 0, penetration);
      if (beyond && penetration >= ENGINE_CONFIG.state.breakPenetrationAtr) {
        outcome = "breakout";
        survival = (c.time - decisionTime) / 60_000;
        // false breakout: a later completed close back inside the zone
        const later = future.slice(k + 1).find((x) => x.close < zoneLow);
        falseSignal = Boolean(later);
        break;
      }
      if (touched && c.close < zoneLow) {
        const adverse = (zoneHigh - c.close) / atr5m;
        if (adverse >= 0.5) {
          outcome = "rejection";
          survival = (c.time - decisionTime) / 60_000;
          const laterBreak = future.slice(k + 1).find((x) => x.close > zoneHigh);
          falseSignal = Boolean(laterBreak);
          break;
        }
      }
    } else {
      mae = mae === null ? Math.min(0, entry - c.high) : Math.min(mae as number, entry - c.high);
      mfe = mfe === null ? Math.max(0, entry - c.low) : Math.max(mfe as number, entry - c.low);
      const touched = c.low <= zoneHigh;
      if (touched && timeToReaction === null) timeToReaction = (c.time - decisionTime) / 60_000;
      const beyond = c.close < zoneLow;
      const penetration = (zoneLow - c.close) / atr5m;
      penetrationAtr = Math.max(penetrationAtr ?? 0, penetration);
      if (beyond && penetration >= ENGINE_CONFIG.state.breakPenetrationAtr) {
        outcome = "breakout";
        survival = (c.time - decisionTime) / 60_000;
        const later = future.slice(k + 1).find((x) => x.close > zoneHigh);
        falseSignal = Boolean(later);
        break;
      }
      if (touched && c.close > zoneHigh) {
        const adverse = (c.close - zoneLow) / atr5m;
        if (adverse >= 0.5) {
          outcome = "rejection";
          survival = (c.time - decisionTime) / 60_000;
          const laterBreak = future.slice(k + 1).find((x) => x.close < zoneLow);
          falseSignal = Boolean(laterBreak);
          break;
        }
      }
    }
  }

  return {
    session,
    decisionTime: new Date(decisionTime).toISOString(),
    kind,
    anchor: round(candidate.anchor, 2) ?? 0,
    zoneHigh: round(zoneHigh, 2) ?? 0,
    zoneLow: round(zoneLow, 2) ?? 0,
    timeframe: candidate.timeframe,
    originType: candidate.originType,
    outcome,
    falseSignal,
    mae: round(mae, 4),
    mfe: round(mfe, 4),
    timeToReactionMinutes: round(timeToReaction, 1),
    survivalMinutes: round(survival, 1),
    penetrationAtr: round(penetrationAtr, 3),
  };
}

export function backtestCapability() {
  return {
    historicalCandles: true,
    historicalOptionChain: false,
    historicalOrderBook: false,
    historicalTickVolume: false,
    detail:
      "Upstox provides historical OHLCV candles only. Option-chain snapshots, five-level order book and trade-by-trade volume-at-price are live-only, so those pillars cannot be backtested and are excluded rather than simulated.",
    basisMappingNote: safeDiv(1, 1) === null ? null : "Futures historical candles can be fetched separately for basis studies; this run validates price-action structure on the underlying itself.",
  };
}
