import { ENGINE_CONFIG } from "@/lib/config";
import {
  clamp,
  round,
  safeDiv,
  mean,
  type Candle,
  type Evidence,
  type LevelKind,
  type LevelScore,
  type PillarResult,
  type ReactionClass,
  type StrengthTrend,
  type Timeframe,
} from "@/lib/engine/core";
import { ev, orderBookImbalance, type LevelOptionsBehaviour } from "@/lib/engine/derivatives";
import { detectAbsorption, type AbsorptionResult, type VolumeProfile } from "@/lib/engine/analytics";
import type { Candidate } from "@/lib/engine/priceAction";

/* =========================================================== MODULE 5 ====
   Fixed scoring architecture: structural PA 25 + price reaction 10 + Buyer/Seller 25 + Options 20 + Futures 10 + Volume Profile 10.
   Missing inputs are never converted into points — they reduce coverage.
   ========================================================================= */

function negRound(v: number | null, dp = 3): number | null {
  return v === null ? null : round(-v, dp);
}

export type ReactionEvaluation = {
  class: ReactionClass;
  rejectionGeometry: {
    wickRatio: number | null;
    closeLocation: number | null;
    penetrationAtr: number | null;
    followThroughAtr: number | null;
  };
  tests: number;
  lastTestAt: string | null;
  bounceEfficiency: number | null;
  priorBounceEfficiency: number | null;
  acceptance: boolean;
  detail: string;
  evidence: Evidence[];
};

export function evaluateReaction(args: {
  level: Candidate;
  m5: Candle[];
  atr5m: number | null;
  atr1m: number | null;
  cmp: number | null;
}): ReactionEvaluation {
  const { level, m5, atr5m, atr1m, cmp } = args;
  const zoneHigh = level.zoneHigh;
  const zoneLow = level.zoneLow;
  const interacting = m5.filter((c) => (level.kind === "resistance" ? c.high >= zoneLow : c.low <= zoneHigh));
  const interactingAfterOrigin = interacting.filter((c) => c.time > new Date(level.originTime).getTime());
  const recent = (interactingAfterOrigin.length ? interactingAfterOrigin : interacting).slice(-4);
  const tests = interactingAfterOrigin.length;
  const lastTest = interactingAfterOrigin.length ? interactingAfterOrigin[interactingAfterOrigin.length - 1] : null;

  const rejectionDistances: number[] = [];
  let wickRatio: number | null = null;
  let closeLocation: number | null = null;
  let penetrationAtr: number | null = null;
  let followThroughAtr: number | null = null;
  let acceptance = false;

  if (lastTest && atr5m) {
    const range = lastTest.high - lastTest.low;
    if (level.kind === "resistance") {
      wickRatio = range > 0 ? round(safeDiv(lastTest.high - Math.max(lastTest.open, lastTest.close), range), 3) : null;
      const denom = zoneHigh - zoneLow;
      closeLocation = denom > 0 ? round(safeDiv(lastTest.close - zoneLow, denom), 3) : round(safeDiv(lastTest.close - zoneLow, atr5m), 3);
      penetrationAtr = negRound(safeDiv(Math.max(0, zoneHigh - lastTest.close), atr5m));
      rejectionDistances.push(Math.max(0, zoneHigh - lastTest.close));
      const after = m5.filter((c) => c.time > lastTest.time).slice(0, 2);
      if (after.length) {
        const moved = Math.max(...after.map((c) => c.close));
        followThroughAtr = round(safeDiv(moved - lastTest.close, atr5m), 3);
        acceptance = after[after.length - 1].close > zoneHigh;
      }
    } else {
      wickRatio = range > 0 ? round(safeDiv(Math.min(lastTest.open, lastTest.close) - lastTest.low, range), 3) : null;
      const denom = zoneHigh - zoneLow;
      closeLocation = denom > 0 ? round(safeDiv(lastTest.close - zoneLow, denom), 3) : round(safeDiv(lastTest.close - zoneLow, atr5m), 3);
      penetrationAtr = round(safeDiv(Math.max(0, lastTest.close - zoneLow), atr5m), 3);
      rejectionDistances.push(Math.max(0, lastTest.close - zoneLow));
      const after = m5.filter((c) => c.time > lastTest.time).slice(0, 2);
      if (after.length) {
        const moved = Math.min(...after.map((c) => c.close));
        followThroughAtr = round(safeDiv(lastTest.close - moved, atr5m), 3);
        acceptance = after[after.length - 1].close < zoneLow;
      }
    }
  }

  const bounce = rejectionDistances.length && atr5m ? round(safeDiv(rejectionDistances[0], atr5m), 3) : null;
  const priorBounce =
    rejectionDistances.length > 1 && atr5m
      ? round(safeDiv(mean(rejectionDistances.slice(0, -1) as number[]) ?? rejectionDistances[0], atr5m), 3)
      : null;

  let classification: ReactionClass = "no_confirmed_reaction";
  const hasRejection = wickRatio !== null && wickRatio >= 0.35 && (bounce === null || bounce >= 0.3);
  if (acceptance) {
    classification = level.kind === "resistance" ? "breakout_pressure" : "breakdown_pressure";
  } else if (hasRejection && followThroughAtr !== null && followThroughAtr >= ENGINE_CONFIG.state.retestFollowThroughAtr) {
    classification = level.kind === "resistance" ? "bearish_rejection" : "bullish_rejection";
  } else if (hasRejection) {
    classification = level.kind === "resistance" ? "bearish_rejection" : "bullish_rejection";
  } else if (lastTest) {
    classification = "price_acceptance";
  }

  const evidence: Evidence[] = [
    ev({
      label: "Rejection wick ratio",
      detail: wickRatio === null ? "No interacting completed candle or range unavailable" : `Last interacting 5m candle wick ratio ${wickRatio}`,
      intended: 3,
      awarded: wickRatio === null ? 0 : clamp(wickRatio / 0.6, 0, 1) * 3,
      valid: wickRatio !== null,
      source: "5m candles",
      timestamp: lastTest?.time ?? null,
    }),
    ev({
      label: "Close location vs zone",
      detail: closeLocation === null ? "Close location unavailable" : `Closed at ${closeLocation} of the zone extent`,
      intended: 3,
      awarded:
        closeLocation === null
          ? 0
          : level.kind === "resistance"
            ? clamp((1 - (closeLocation as number)) / 1, 0, 1) * 3
            : clamp((closeLocation as number) / 1, 0, 1) * 3,
      valid: closeLocation !== null,
      source: "5m candles",
      timestamp: lastTest?.time ?? null,
    }),
    ev({
      label: "Zone penetration (ATR-normalized)",
      detail: penetrationAtr === null ? "ATR unavailable or no interacting candle" : `Penetration ${penetrationAtr} ATR(5m)`,
      intended: 2,
      awarded: penetrationAtr === null ? 0 : clamp(1 - Math.abs(penetrationAtr) / 1.2, 0, 1) * 2,
      valid: penetrationAtr !== null,
      source: "5m candles + ATR(14)",
      timestamp: lastTest?.time ?? null,
    }),
    ev({
      label: "Follow-through after test",
      detail: followThroughAtr === null ? "No completed candle after the last test yet" : `Follow-through ${followThroughAtr} ATR(5m)`,
      intended: 2,
      awarded: followThroughAtr === null ? 0 : clamp(followThroughAtr / 0.8, 0, 1) * 2,
      valid: followThroughAtr !== null,
      source: "5m candles",
      timestamp: lastTest?.time ?? null,
    }),
    ev({
      label: "Bounce efficiency",
      detail:
        bounce === null
          ? "No measurable rejection distance yet"
          : `Bounce efficiency ${bounce} ATR(5m)${priorBounce !== null ? ` vs prior average ${priorBounce}` : ""}`,
      intended: 10,
      awarded:
        bounce === null
          ? 0
          : clamp(bounce / 1.0, 0, 1) * 5 + (priorBounce === null ? 0 : (bounce >= priorBounce ? 1 : clamp(bounce / priorBounce, 0, 1)) * 5),
      valid: bounce !== null,
      source: "5m candles + ATR(14)",
      timestamp: lastTest?.time ?? null,
    }),
  ];

  const detail =
    tests === 0
      ? "Level has not been tested since formation — no live reaction evidence yet (touch count alone is never used as a penalty)"
      : `${tests} completed-candle interaction(s); last test ${lastTest ? new Date(lastTest.time).toISOString() : "unknown"}; classification ${classification}`;

  return {
    class: classification,
    rejectionGeometry: { wickRatio, closeLocation, penetrationAtr, followThroughAtr },
    tests,
    lastTestAt: lastTest ? new Date(lastTest.time).toISOString() : null,
    bounceEfficiency: bounce,
    priorBounceEfficiency: priorBounce,
    acceptance,
    detail,
    evidence: evidence.slice(0, 4).concat(evidence.slice(4)),
  };
}

export type BreakSweepResult = {
  break: "none" | "potential" | "confirmed" | "failed" | "retest";
  breakPenetrationAtr: number | null;
  breakVolume: number | null;
  sweep: "none" | "probable_sweep" | "confirmed_rejection_after_sweep" | "unconfirmed_sweep" | "failed_sweep_acceptance";
  sweepDistanceAtr: number | null;
  detail: string;
  evidence: string[];
};

/**
 * Breakout / breakdown and liquidity-sweep evaluation. Uses completed candles
 * only for structural confirmation and never claims intent behind a sweep.
 */
export function detectBreakAndSweep(args: {
  level: Candidate;
  m5: Candle[];
  m1: Candle[];
  atr5m: number | null;
  atr1m: number | null;
  relativeVolume: number | null;
  vwap: number | null;
}): BreakSweepResult {
  const { level, m5, m1, atr5m, atr1m, relativeVolume, vwap } = args;
  const origin = new Date(level.originTime).getTime();
  const after = m5.filter((c) => c.time > origin);
  const beyond = after.filter((c) => (level.kind === "resistance" ? c.close > level.zoneHigh : c.close < level.zoneLow));

  let breakState: BreakSweepResult["break"] = "none";
  let breakPenetrationAtr: number | null = null;
  let breakVolume: number | null = null;
  const evidence: string[] = [];

  if (beyond.length && atr5m) {
    // The break candle is the FIRST completed candle that closes beyond the zone
    // with at least the required ATR-normalized penetration. Confirmation then
    // requires the NEXT completed candle to keep trading beyond the zone.
    const penetrationOf = (c: Candle) =>
      round(
        safeDiv(level.kind === "resistance" ? c.close - level.zoneHigh : level.zoneLow - c.close, atr5m),
        3,
      );
    const first = beyond.find((c) => ((penetrationOf(c) as number | null) ?? 0) >= ENGINE_CONFIG.state.breakPenetrationAtr) ?? beyond[0];
    breakPenetrationAtr = penetrationOf(first);
    const avgVol = mean(after.filter((c) => c.time < first.time).map((c) => c.volume)) ?? null;
    breakVolume = avgVol ? round(safeDiv(first.volume, avgVol), 3) : null;
    evidence.push(
      `Completed close beyond zone: ${breakPenetrationAtr} ATR(5m) at ${new Date(first.time).toISOString()}, relative candle volume ${breakVolume ?? "unavailable"}`,
    );
    const idx = after.indexOf(first);
    const next = after[idx + 1];
    const held = next ? (level.kind === "resistance" ? next.close > level.zoneHigh : next.close < level.zoneLow) : false;
    const recovered = next ? (level.kind === "resistance" ? next.close < level.zoneLow : next.close > level.zoneHigh) : false;

    if (recovered) {
      breakState = "failed";
      evidence.push("Next completed candle closed back through the zone — breakout attempt failed");
    } else if (held) {
      breakState = "confirmed";
      evidence.push("Next completed candle held beyond the zone — breakout confirmed on completed candles only");
    } else if (next) {
      const retestOk =
        level.kind === "resistance"
          ? next.low <= level.zoneHigh && next.close > level.zoneLow
          : next.high >= level.zoneLow && next.close < level.zoneHigh;
      breakState = retestOk ? "retest" : "potential";
      evidence.push(retestOk ? "Retest of the broken zone accepted" : "No follow-through yet — breakout remains potential");
    } else {
      breakState = "potential";
      evidence.push("No completed candle after the break candle yet — confirmation pending");
    }
    if (vwap !== null) {
      evidence.push(`VWAP positioning at break candle: ${round(vwap, 2)} vs close ${first.close}`);
    }
    if (relativeVolume !== null) evidence.push(`Session relative volume at evaluation: ${relativeVolume}`);
  }

  // Liquidity sweep: wick beyond the zone boundary with a close back inside.
  let sweep: BreakSweepResult["sweep"] = "none";
  let sweepDistanceAtr: number | null = null;
  if (atr1m) {
    const recentM1 = m1.slice(-30);
    const sweepCandle = recentM1.find((c) =>
      level.kind === "resistance" ? c.high > level.zoneHigh && c.close <= level.zoneHigh : c.low < level.zoneLow && c.close >= level.zoneLow,
    );
    if (sweepCandle) {
      const extreme = level.kind === "resistance" ? sweepCandle.high - level.zoneHigh : level.zoneLow - sweepCandle.low;
      sweepDistanceAtr = round(safeDiv(extreme, atr1m), 3);
      if (sweepDistanceAtr !== null && sweepDistanceAtr >= ENGINE_CONFIG.state.sweepMinAtr && sweepDistanceAtr <= ENGINE_CONFIG.state.sweepMaxAtr) {
        sweep = "probable_sweep";
        const afterSweep = recentM1.filter((c) => c.time > sweepCandle.time).slice(0, 3);
        const rejected = afterSweep.every((c) => (level.kind === "resistance" ? c.close < level.zoneHigh : c.close > level.zoneLow));
        if (rejected && afterSweep.length) sweep = "confirmed_rejection_after_sweep";
        evidence.push(
          `Wick ${sweepDistanceAtr} ATR(1m) beyond the zone with a close back inside; ${afterSweep.length} subsequent 1m candles ${
            rejected ? "held inside" : "did not confirm rejection"
          }`,
        );
      } else {
        sweep = "unconfirmed_sweep";
        evidence.push(`Wick beyond zone measured ${sweepDistanceAtr} ATR(1m) — outside the sweep evidence band`);
      }
    }
  }

  const detailParts: string[] = [];
  if (breakState !== "none") detailParts.push(`Break state: ${breakState}`);
  if (sweep !== "none") detailParts.push(`Sweep state: ${sweep.replace(/_/g, " ")}`);
  if (!detailParts.length) detailParts.push("No completed candle has closed beyond the zone and no qualifying sweep wick was detected");

  return {
    break: breakState,
    breakPenetrationAtr,
    breakVolume,
    sweep,
    sweepDistanceAtr,
    detail: detailParts.join(" · "),
    evidence,
  };
}

export type ScoreInput = {
  level: Candidate;
  cmp: number | null;
  atr5m: number | null;
  reaction: ReactionEvaluation;
  options: LevelOptionsBehaviour | null;
  futuresImbalance: number | null;
  futuresImbalanceAgeMs: number | null;
  profile: VolumeProfile | null;
  profileSourceLabel: string | null;
  absorption: AbsorptionResult | null;
  relativeVolume: number | null;
  now: number;
  buyerSellerScore: number | null;
  buyerSellerEvidence: string[];
  futuresPositionScore: number | null;
  futuresPositionLabel: string;
  futuresEvidence: string[];
};

function scaleEvidence(items: Evidence[], factor: number): Evidence[] {
  return items.map(e => ({ ...e, intended: e.intended * factor, awarded: e.awarded * factor }));
}

function pillar(key: PillarResult["key"], label: string, max: number, evidence: Evidence[], missing: string[]): PillarResult {
  const intended = evidence.reduce((s, e) => s + e.intended, 0);
  const awarded = evidence.reduce((s, e) => s + (e.valid ? e.awarded : 0), 0);
  const validIntended = evidence.reduce((s, e) => s + (e.valid ? e.intended : 0), 0);
  return {
    key,
    label,
    max,
    awarded: round(Math.min(max, awarded), 2) ?? 0,
    intended,
    coverage: round(validIntended > 0 ? (validIntended / intended) * 100 : 0, 1) ?? 0,
    evidence,
    missing,
  };
}

export function scoreLevel(input: ScoreInput): { score: LevelScore; reaction: ReactionEvaluation; absorption: AbsorptionResult } {
  const { level, cmp, atr5m, reaction, options, futuresImbalance, profile, profileSourceLabel, relativeVolume, now } = input;

  /* -------------------------------------------- Pillar 1 — price action (35) */
  const paEvidence: Evidence[] = [];
  const tfPoints = level.timeframe === "15m" ? 12 : level.timeframe === "5m" ? 9 : level.timeframe === "1d" ? 10 : 6;
  paEvidence.push(
    ev({
      label: "Timeframe quality",
      detail: `Anchor structure confirmed on ${level.timeframe} completed candles`,
      intended: 12,
      awarded: tfPoints,
      valid: true,
      source: `${level.timeframe} candles`,
      timestamp: level.originTime,
    }),
  );

  const impulseValid = level.impulseAtr !== null && level.displacementValidated;
  paEvidence.push(
    ev({
      label: "Impulse displacement",
      detail:
        level.impulseAtr === null
          ? "ATR unavailable — displacement not validated (level kept, but this evidence is not scored)"
          : `Departure displacement ${level.impulseAtr} ATR ${impulseValid ? "≥ 0.6 threshold" : "< 0.6 threshold"}`,
      intended: 10,
      awarded: impulseValid ? clamp((level.impulseAtr as number) / 1.2, 0, 1) * 10 : 0,
      valid: impulseValid,
      source: "ATR(14) normalized displacement",
      timestamp: level.originTime,
    }),
  );

  const confluenceSet = new Set(level.confluence);
  const distinctTf = new Set(level.confluence.map((c) => c.split("@")[1]));
  const confluenceItems: Array<{ label: string; points: number; present: boolean; detail: string }> = [
    { label: "Equal highs/lows", points: 3, present: [...confluenceSet].some((c) => c.startsWith("equal_")), detail: "Repeated confirmed pivots within tolerance" },
    { label: "Previous day levels", points: 3, present: [...confluenceSet].some((c) => /^(pdh|pdl|pdc)@/.test(c)) || ["pdh", "pdl", "pdc"].includes(level.originType), detail: "PDH/PDL/PDC overlap" },
    { label: "Opening range", points: 3, present: [...confluenceSet].some((c) => /^(orh|orl)@/.test(c)) || ["orh", "orl"].includes(level.originType), detail: "Opening-range boundary overlap" },
    { label: "Independent timeframe alignment", points: 4, present: distinctTf.size >= 2, detail: `${distinctTf.size} independent timeframes contribute (${[...distinctTf].join(", ") || "none"})` },
  ];
  for (const item of confluenceItems) {
    paEvidence.push(
      ev({
        label: item.label,
        detail: item.present ? item.detail : "Not present for this candidate",
        intended: item.points,
        awarded: item.present ? item.points : 0,
        valid: true,
        source: "price-action structure",
        timestamp: level.originTime,
      }),
    );
  }
  const pa = pillar("pa", "Structural Price Action", ENGINE_CONFIG.score.paMax, scaleEvidence(paEvidence,25/35), []);

  /* ----------------------------------------- Pillar 3 — options intel (20) */
  const optEvidence: Evidence[] = [];
  const notes: string[] = [];
  if (!options || options.nearestStrikes.length === 0) {
    optEvidence.push(
      ev({
        label: "Relevant strike OI",
        detail: "No option-chain snapshot available for this level — options pillar not scored",
        intended: 10,
        awarded: 0,
        valid: false,
        source: "option-chain v2",
        timestamp: null,
        freshness: "missing",
      }),
    );
    optEvidence.push(
      ev({
        label: "Premium reaction",
        detail: "Premium observations unavailable",
        intended: 8,
        awarded: 0,
        valid: false,
        source: "option-chain v2",
        timestamp: null,
        freshness: "missing",
      }),
    );
    optEvidence.push(
      ev({
        label: "Order-book imbalance",
        detail: "Contract depth unavailable",
        intended: 7,
        awarded: 0,
        valid: false,
        source: "market quote depth",
        timestamp: null,
        freshness: "missing",
      }),
    );
    notes.push("Options intelligence disabled: no valid option-chain snapshot");
  } else {
    const side = level.kind === "resistance" ? "CE" : "PE";
    const strikes = options.nearestStrikes;
    const oiSum = strikes.reduce((s, k) => s + (k.oi ?? 0), 0);
    const maxOi = Math.max(...strikes.map((k) => k.oi ?? 0));
    const concentration = oiSum > 0 ? maxOi / oiSum : null;
    const oiChange5m = strikes.reduce((s, k) => s + (k.oiChange5m ?? 0), 0);
    const defendingOi = options.side === "CE" ? strikes.reduce((s, k) => s + (k.oiChange5m ?? 0), 0) : 0;
    const oppositeOiChange = strikes.reduce((s, k) => s + (k.oiChange5m ?? 0), 0);

    // Concentration (max 5) — how much of the relevant side sits on these strikes.
    optEvidence.push(
      ev({
        label: "Relevant strike OI concentration",
        detail: `${side} OI on nearest strikes ${strikes.map((k) => `${k.strike}=${k.oi ?? "n/a"}`).join(", ")}; largest strike share ${concentration === null ? "unavailable" : round(concentration, 2)}`,
        intended: 5,
        awarded: concentration === null ? 0 : clamp(concentration / 0.45, 0, 1) * 5,
        valid: concentration !== null,
        source: "option-chain v2",
        timestamp: options.evidence[0]?.timestamp ?? null,
      }),
    );

    // Directional consistency (max 5) — requires OI + premium + underlying together.
    const consistent = options.oiInterpretation !== "ambiguous" && options.oiInterpretation !== "insufficient_evidence";
    optEvidence.push(
      ev({
        label: "OI change + velocity consistency",
        detail: `${options.classificationLabel}; 5m OI change on tracked strikes ${
          round(oiChange5m, 0) ?? "unavailable"
        }; interpretation ${options.oiInterpretation}. OI increase alone never awards full strength.`,
        intended: 5,
        awarded: consistent ? clamp(1 - Math.abs(defendingOi - oppositeOiChange) / Math.max(1, Math.abs(oppositeOiChange) + 1), 0.4, 1) * 5 : options.oiInterpretation === "ambiguous" ? 1.5 : 0,
        valid: options.oiInterpretation !== "insufficient_evidence",
        source: "option-chain v2 snapshots",
        timestamp: options.evidence[0]?.timestamp ?? null,
      }),
    );

    const residual = options.premiumResidual;
    const residualValid = Boolean(residual?.valid);
    const residualAbs = residual?.residual !== null && residual?.residual !== undefined ? Math.abs(residual.residual) : null;
    const residualPct = residual?.residualPctOfPremium ?? null;
    const favourable = residualValid && residualPct !== null && ((level.kind === "resistance" && (residual as { residual: number | null }).residual !== null && (residual as { residual: number }).residual < 0) || (level.kind === "support" && (residual as { residual: number }).residual > 0));
    optEvidence.push(
      ev({
        label: "Premium reaction residual",
        detail: residual
          ? residual.valid
            ? `ΔP actual ${residual.actualChange} vs delta-adjusted prediction ${residual.predictedChange} → residual ${residual.residual} (${residualPct}% of premium) using ${residual.greeksUsed.join("+")}`
            : `Residual rejected: ${residual.reason}`
          : "Premium residual unavailable (needs two timestamped observations with Greeks)",
        intended: 8,
        awarded: residualValid ? (residualPct !== null ? clamp((10 - Math.abs(residualPct)) / 10, 0, 1) * 4 + (favourable ? 4 : 0) : 0) : 0,
        valid: residualValid,
        source: "option premiums + provider Greeks",
        timestamp: residual ? null : null,
      }),
    );

    const obImbalance = options.orderBookImbalance;
    const aligned = obImbalance !== null && ((level.kind === "support" && obImbalance > 0) || (level.kind === "resistance" && obImbalance < 0));
    optEvidence.push(
      ev({
        label: "Option order-book imbalance",
        detail: obImbalance === null ? "Option depth unavailable" : `Option (TBQ-TSQ)/(TBQ+TSQ) = ${obImbalance}`,
        intended: 4,
        awarded: obImbalance === null ? 0 : Math.abs(obImbalance) * (aligned ? 4 : 2),
        valid: obImbalance !== null,
        source: "market quote depth",
        timestamp: options.evidence[0]?.timestamp ?? null,
      }),
    );
    notes.push("Displayed depth is not guaranteed executable liquidity; imbalance is a pressure indicator only");
  }
  const optionsPillar = pillar("options", "Options Intelligence", ENGINE_CONFIG.score.optionsMax, scaleEvidence(optEvidence,20/22), notes);

  /* -------------------------------------------- Pillar 6 — volume (10) */
  const volEvidence: Evidence[] = [];
  if (!profile) {
    volEvidence.push(
      ev({
        label: "Volume-profile confluence",
        detail: `No session volume profile available (${profileSourceLabel ?? "no volume source"}) — pillar not scored`,
        intended: 10,
        awarded: 0,
        valid: false,
        source: "session candles",
        timestamp: null,
        freshness: "missing",
      }),
    );
  } else {
    const tol = (atr5m ?? 0) * 0.5 || 0;
    const refs: Array<{ label: string; price: number | null; points: number }> = [
      { label: "POC", price: profile.poc, points: 3 },
      { label: "VAH", price: profile.vah, points: 2.5 },
      { label: "VAL", price: profile.val, points: 2.5 },
      { label: "VWAP", price: profile.vwap, points: 2 },
    ];
    const hit = refs.filter((r) => r.price !== null && Math.abs((r.price as number) - level.anchor) <= (tol || (r.price as number) * 0.002));
    volEvidence.push(
      ev({
        label: "Profile confluence",
        detail:
          hit.length === 0
            ? `No overlap with POC/VAH/VAL/VWAP within tolerance (POC ${profile.poc}, VAH ${profile.vah}, VAL ${profile.val}, VWAP ${profile.vwap})`
            : `${hit.map((h) => h.label).join(", ")} overlap; profile source ${profileSourceLabel}`,
        intended: 10,
        awarded: hit.reduce((s, h) => s + h.points, 0),
        valid: profile.poc !== null,
        source: "session volume profile",
        timestamp: now,
      }),
    );
  }

  const absorption = input.absorption ?? detectAbsorption({ recentCandles: [], zoneHigh: level.zoneHigh, zoneLow: level.zoneLow, atr5m, relativeVolume: relativeVolume ?? null });
  const absPoints =
    absorption.classification === "probable_absorption"
      ? 10
      : absorption.classification === "probable_rejection"
        ? 7
        : absorption.classification === "high_volume_no_displacement"
          ? 4
          : 0;
  volEvidence.push(
    ev({
      label: "Absorption / relative volume",
      detail: absorption.detail,
      intended: 10,
      awarded: absPoints,
      valid: absorption.classification !== "insufficient_evidence",
      source: "session candles + relative volume",
      timestamp: now,
    }),
  );
  if (relativeVolume === null) {
    volEvidence.push(
      ev({
        label: "Relative volume baseline",
        detail: "Relative volume unavailable — no prior-session volume baseline to compare against",
        intended: 0,
        awarded: 0,
        valid: false,
        source: "session candles",
        timestamp: null,
        freshness: "missing",
      }),
    );
  }
  const volume = pillar("volume", "Volume Profile", ENGINE_CONFIG.score.volumeMax, scaleEvidence(volEvidence,10/20), []);

  /* -------------------- Price reaction is a 10-point sub-pillar of PA. */
  const reactionPillar = pillar("reaction", "Live Price Reaction", ENGINE_CONFIG.score.reactionMax, scaleEvidence(reaction.evidence,10/20), [
    reaction.tests === 0 ? "Level untested: no reaction evidence available yet" : "",
  ].filter(Boolean));

  /* -------------------- Buyer/Seller control validates level defence. */
  const bsEvidence = [ev({label:"Buyer/Seller control at level",detail:input.buyerSellerScore===null?"Buyer/Seller evidence unavailable":`${input.level.kind==="support"?"Buyer":"Seller"} control evidence score ${input.buyerSellerScore}/100`,intended:25,awarded:input.buyerSellerScore===null?0:clamp(input.buyerSellerScore/100,0,1)*25,valid:input.buyerSellerScore!==null,source:"Buyer–Seller Control Oscillator",timestamp:now,freshness:input.buyerSellerScore===null?"missing":"fresh"}),...input.buyerSellerEvidence.map((detail,i)=>ev({label:`Control evidence ${i+1}`,detail,intended:0,awarded:0,valid:true,source:"Buyer–Seller Control",timestamp:now}))];
  const buyerSeller = pillar("buyerSeller","Buyer–Seller Control",ENGINE_CONFIG.score.buyerSellerMax,bsEvidence,input.buyerSellerScore===null?["No valid buyer/seller control score"]:[]);

  /* -------------------- Futures positioning cross-check. */
  const futuresEvidence = [ev({label:"Futures positioning",detail:input.futuresPositionLabel,intended:10,awarded:input.futuresPositionScore===null?0:clamp(input.futuresPositionScore/100,0,1)*10,valid:input.futuresPositionScore!==null,source:"Futures price + OI",timestamp:now,freshness:input.futuresPositionScore===null?"missing":"fresh"}),...input.futuresEvidence.map((detail,i)=>ev({label:`Futures evidence ${i+1}`,detail,intended:0,awarded:0,valid:true,source:"Futures intelligence",timestamp:now})),ev({label:"Displayed futures depth imbalance",detail:futuresImbalance===null?"Futures depth unavailable":"Resting bid/ask depth imbalance "+futuresImbalance,intended:0,awarded:0,valid:futuresImbalance!==null,source:"Market depth",timestamp:input.futuresImbalanceAgeMs===null?null:new Date(now-input.futuresImbalanceAgeMs).toISOString()} )];
  const futures = pillar("futures","Futures Positioning",ENGINE_CONFIG.score.futuresMax,futuresEvidence,input.futuresPositionScore===null?["Synchronized futures price/OI evidence unavailable"]:[]);

  const pillars = { pa, reaction:reactionPillar, buyerSeller, options: optionsPillar, futures, volume };
  const base = round(Math.min(100,pa.awarded+reactionPillar.awarded+buyerSeller.awarded+optionsPillar.awarded+futures.awarded+volume.awarded),1) ?? 0;
  const coverage = round((pa.coverage*pa.max+reactionPillar.coverage*reactionPillar.max+buyerSeller.coverage*buyerSeller.max+optionsPillar.coverage*optionsPillar.max+futures.coverage*futures.max+volume.coverage*volume.max)/100,1) ?? 0;

  const score: LevelScore = {
    base,
    pillars,
    coverage,
    provisional: coverage < ENGINE_CONFIG.score.minCoverageForConfident,
    insufficient: coverage < ENGINE_CONFIG.score.provisionalCoverage,
    method:
      "base = Structural PA ≤25 + completed-candle reaction ≤10 + Buyer/Seller control ≤25 + Options ≤20 + Futures positioning ≤10 + Volume Profile ≤10. Each component is independently validated; unavailable inputs contribute no points and reduce weighted coverage. The score is structural evidence strength, not a rejection probability.",
  };

  return { score, reaction, absorption };
}

/* =========================================================== MODULE 6 ====
   Strength trend + lifecycle state machine (separate from strength itself).
   ========================================================================= */

export type TrendUpdate = {
  trend: StrengthTrend;
  delta: number | null;
  persistence: number;
  basis: string;
};

export function evaluateTrend(history: Array<{ score: number }>, current: number): TrendUpdate {
  if (history.length < 2) {
    return { trend: "insufficient_evidence", delta: null, persistence: 0, basis: "Fewer than two valid score observations" };
  }
  const prev = history[history.length - 1].score;
  const delta = round(current - prev, 2);
  const threshold = ENGINE_CONFIG.score.trendDelta;
  if (delta === null) {
    return { trend: "insufficient_evidence", delta: null, persistence: history.length, basis: "Score delta could not be computed" };
  }
  let trend: StrengthTrend = "stable";
  if (delta >= threshold) trend = "strengthening";
  else if (delta <= -threshold) trend = "weakening";

  // Persistence: require several consecutive directional moves before flipping.
  if (trend !== "stable") {
    const recent = history.slice(-ENGINE_CONFIG.score.trendPersistence).map((h) => h.score);
    const consistent =
      trend === "strengthening" ? recent.every((s, i) => i === 0 || s >= recent[i - 1]) : recent.every((s, i) => i === 0 || s <= recent[i - 1]);
    if (!consistent) {
      return { trend: "stable", delta, persistence: recent.length, basis: `Δ${delta} ≥ ${threshold} but persistence not confirmed across ${ENGINE_CONFIG.score.trendPersistence} updates` };
    }
    return { trend, delta, persistence: recent.length, basis: `Δ${delta} ≥ ${threshold} confirmed across ${recent.length} updates` };
  }
  return { trend: "stable", delta, persistence: history.length, basis: `|Δ${delta}| < ${threshold} — inside hysteresis band` };
}

/* ================================================== MODULE 14 — selection */

export type SelectionSlot = {
  role: "immediate_support" | "primary_support" | "immediate_resistance" | "primary_resistance";
  label: string;
  levelId: string | null;
  reason: string;
};

export function selectLevels(
  levels: Array<{ id: string; kind: LevelKind; anchor: number; score: LevelScore; timeframe: Timeframe; originTime: string; state: { lifecycle: string } }>,
  cmp: number | null,
): { slots: SelectionSlot[]; immediateSupport: string | null; primarySupport: string | null; immediateResistance: string | null; primaryResistance: string | null } {
  const empty: SelectionSlot[] = [
    { role: "immediate_support", label: "Immediate Support", levelId: null, reason: "No qualified support below the current market price" },
    { role: "primary_support", label: "Primary Support", levelId: null, reason: "No second distinct qualified support below the current market price" },
    { role: "immediate_resistance", label: "Immediate Resistance", levelId: null, reason: "No qualified resistance above the current market price" },
    { role: "primary_resistance", label: "Primary Resistance", levelId: null, reason: "No second distinct qualified resistance above the current market price" },
  ];

  if (cmp === null) {
    return { slots: empty.map((s) => ({ ...s, reason: `${s.reason} (no valid spot price)` })), immediateSupport: null, primarySupport: null, immediateResistance: null, primaryResistance: null };
  }

  const qualified = levels.filter((l) => !["broken", "expired"].includes(l.state.lifecycle));
  const below = qualified.filter((l) => l.anchor < cmp).sort((a, b) => b.anchor - a.anchor);
  const above = qualified.filter((l) => l.anchor > cmp).sort((a, b) => a.anchor - b.anchor);
  const rank = (l: { score: LevelScore; timeframe: Timeframe }) => l.score.base * (l.timeframe === "15m" ? 1.1 : l.timeframe === "5m" ? 1 : 0.9);

  const pick = (arr: typeof below, slotIndex: number): SelectionSlot => {
    const slot = empty[slotIndex];
    if (arr.length === 0) return slot;
    const first = arr[0];
    if (slot.role.startsWith("immediate")) {
      return { ...slot, levelId: first.id, reason: `Nearest qualified ${first.kind} below/above CMP at ${round(first.anchor, 2)} with base score ${first.score.base} (coverage ${first.score.coverage}%)` };
    }
    if (arr.length < 2) {
      return { ...slot, reason: "Only one distinct qualified level exists on this side — no second structural level is fabricated" };
    }
    const rest = arr.slice(1);
    const best = [...rest].sort((a, b) => rank(b) - rank(a))[0];
    return { ...slot, levelId: best.id, reason: `Next distinct qualified structure at ${round(best.anchor, 2)}, selected on score/timeframe rank (score ${best.score.base}, ${best.timeframe})` };
  };

  const slots = [pick(below, 0), pick(below, 1), pick(above, 2), pick(above, 3)];
  return {
    slots,
    immediateSupport: slots[0].levelId,
    primarySupport: slots[1].levelId,
    immediateResistance: slots[2].levelId,
    primaryResistance: slots[3].levelId,
  };
}
