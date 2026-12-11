import { ENGINE_CONFIG } from "@/lib/config";
import { istDateString, istMinutes } from "@/lib/time";
import { quantile, round, safeDiv, type DataQualityReport, type Freshness } from "@/lib/engine/core";
import type { Candle } from "@/lib/upstox/marketData";

/* =========================================================== MODULE 4 ====
   Volume profile built from actually traded futures (index) or equity volume.
   Where candle volume is distributed across price bins this is an OHLCV-based
   approximation, never an exchange trade-by-trade volume-at-price feed.
   ========================================================================= */

export type ProfileBin = { priceLow: number; priceHigh: number; mid: number; volume: number };

export type VolumeProfile = {
  bins: ProfileBin[];
  poc: number | null;
  vah: number | null;
  val: number | null;
  hvn: number[];
  lvn: number[];
  vwap: number | null;
  vwapStdev: number | null;
  bands: { vwapMinus2: number | null; vwapMinus1: number | null; vwapPlus1: number | null; vwapPlus2: number | null };
  totalVolume: number | null;
  sessionDate: string | null;
  methodology: string;
};

function sessionCandlesFor(candles: Candle[], sessionDate: string): Candle[] {
  return candles.filter((c) => istDateString(new Date(c.time)) === sessionDate);
}

/**
 * Builds the intraday session profile for the supplied (real) candles. Only
 * candles belonging to the current exchange session are included; previous
 * sessions are kept separately by the caller.
 */
export function buildVolumeProfile(
  allCandles: Candle[],
  sessionDate: string | null,
  opts?: { binCount?: number; valueAreaPct?: number },
): VolumeProfile | null {
  const binCount = opts?.binCount ?? ENGINE_CONFIG.volume.binCount;
  const valueAreaPct = opts?.valueAreaPct ?? ENGINE_CONFIG.volume.valueAreaPct;
  const candles = sessionDate ? sessionCandlesFor(allCandles, sessionDate) : allCandles;
  if (candles.length < 3) return null;

  const low = Math.min(...candles.map((c) => c.low));
  const high = Math.max(...candles.map((c) => c.high));
  if (!(high > low)) return null;
  const step = (high - low) / binCount;

  const bins: ProfileBin[] = Array.from({ length: binCount }, (_, i) => ({
    priceLow: low + i * step,
    priceHigh: low + (i + 1) * step,
    mid: low + (i + 0.5) * step,
    volume: 0,
  }));

  // OHLCV approximation: spread each candle's volume evenly across its range.
  for (const c of candles) {
    const cLow = Math.max(c.low, low);
    const cHigh = Math.min(c.high, high);
    if (cHigh <= cLow) {
      const idx = Math.min(binCount - 1, Math.max(0, Math.floor(((cLow - low) / step) | 0)));
      bins[idx].volume += c.volume;
      continue;
    }
    const startIdx = Math.max(0, Math.floor((cLow - low) / step));
    const endIdx = Math.min(binCount - 1, Math.floor((cHigh - low) / step));
    const span = endIdx - startIdx + 1;
    const per = span > 0 ? c.volume / span : c.volume;
    for (let i = startIdx; i <= endIdx; i += 1) bins[i].volume += per;
  }

  const totalVolume = candles.reduce((s, c) => s + c.volume, 0);
  const pocBin = bins.reduce((best, b) => (b.volume > best.volume ? b : best), bins[0]);

  // Value area expansion around the POC.
  const pocIdx = bins.indexOf(pocBin);
  let lo = pocIdx;
  let hi = pocIdx;
  let accumulated = pocBin.volume;
  const target = totalVolume * valueAreaPct;
  while (accumulated < target && (lo > 0 || hi < binCount - 1)) {
    const below = lo > 0 ? bins[lo - 1].volume : -1;
    const above = hi < binCount - 1 ? bins[hi + 1].volume : -1;
    if (above >= below) {
      hi += 1;
      accumulated += Math.max(0, above);
    } else {
      lo -= 1;
      accumulated += Math.max(0, below);
    }
  }

  const weightedPrice = candles.reduce((s, c) => s + ((c.high + c.low + c.close) / 3) * c.volume, 0);
  const vwap = totalVolume > 0 ? weightedPrice / totalVolume : null;
  const variance = totalVolume > 0
    ? candles.reduce((s, c) => s + ((c.high + c.low + c.close) / 3 - (vwap as number)) ** 2 * c.volume, 0) / totalVolume
    : null;
  const vwapStdev = variance !== null ? Math.sqrt(variance) : null;

  const traded = bins.filter((b) => b.volume > 0).map((b) => b.volume);
  const hvnThreshold = quantile(traded, ENGINE_CONFIG.volume.hvnQuantile);
  const lvnThreshold = quantile(traded, ENGINE_CONFIG.volume.lvnQuantile);
  const hvn = bins.filter((b) => hvnThreshold !== null && b.volume >= (hvnThreshold as number)).map((b) => round(b.mid, 2)!);
  const lvn = bins
    .filter((b) => lvnThreshold !== null && b.volume <= (lvnThreshold as number) && b.volume > 0)
    .map((b) => round(b.mid, 2)!);

  return {
    bins,
    poc: round(pocBin.mid, 2),
    vah: round(bins[hi].priceHigh, 2),
    val: round(bins[lo].priceLow, 2),
    hvn: hvn.slice(0, 6),
    lvn: lvn.slice(0, 6),
    vwap: round(vwap, 2),
    vwapStdev: round(vwapStdev, 2),
    bands: {
      vwapMinus2: vwapStdev !== null ? round((vwap as number) - 2 * vwapStdev, 2) : null,
      vwapMinus1: vwapStdev !== null ? round((vwap as number) - vwapStdev, 2) : null,
      vwapPlus1: vwapStdev !== null ? round((vwap as number) + vwapStdev, 2) : null,
      vwapPlus2: vwapStdev !== null ? round((vwap as number) + 2 * vwapStdev, 2) : null,
    },
    totalVolume: round(totalVolume, 0),
    sessionDate,
    methodology:
      "Volume allocated evenly across each candle's high–low range (OHLCV approximation). Upstox does not provide a trade-by-trade volume-at-price feed, so this is not exchange tick data.",
  };
}

/** Relative volume vs the average volume traded in the same session window. */
export function computeRelativeVolume(
  sessionCandles: Candle[],
  priorSessions: Candle[],
  windowMinutes = 30,
): number | null {
  if (sessionCandles.length === 0 || priorSessions.length === 0) return null;
  const last = sessionCandles[sessionCandles.length - 1];
  const windowStart = last.time - windowMinutes * 60_000;
  const recent = sessionCandles.filter((c) => c.time >= windowStart);
  if (recent.length === 0) return null;

  const elapsedMinutes = istMinutes(new Date(last.time)) - 555;
  if (elapsedMinutes <= 0) return null;
  const priorDates = Array.from(new Set(priorSessions.map((c) => istDateString(new Date(c.time)))));
  const perDayExpected =
    priorSessions.reduce((s, c) => s + c.volume, 0) / Math.max(1, priorDates.length) / 375; // 375 traded minutes
  const expected = perDayExpected * Math.min(elapsedMinutes, windowMinutes);
  const actual = recent.reduce((s, c) => s + c.volume, 0);
  return round(safeDiv(actual, expected), 3);
}

export type AbsorptionResult = {
  classification: "probable_absorption" | "probable_rejection" | "high_volume_no_displacement" | "insufficient_evidence";
  relativeVolume: number | null;
  displacementAtr: number | null;
  repeatedAttempts: number;
  detail: string;
  evidence: string[];
};

/**
 * Absorption needs more than one narrow high-volume candle: we require elevated
 * relative volume, limited ATR-normalized displacement AND repeated attempts.
 */
export function detectAbsorption(args: {
  recentCandles: Candle[];
  zoneHigh: number;
  zoneLow: number;
  atr5m: number | null;
  relativeVolume: number | null;
}): AbsorptionResult {
  const { recentCandles, zoneHigh, zoneLow, atr5m, relativeVolume } = args;
  const touching = recentCandles.filter((c) => c.high >= zoneLow && c.low <= zoneHigh);
  if (touching.length === 0 || !atr5m) {
    return {
      classification: "insufficient_evidence",
      relativeVolume,
      displacementAtr: null,
      repeatedAttempts: touching.length,
      detail: "No completed candles interacted with the zone or ATR unavailable",
      evidence: [],
    };
  }
  const body = Math.abs(touching[touching.length - 1].close - touching[touching.length - 1].open);
  const displacementAtr = round(safeDiv(body, atr5m), 3);
  const rangeAtr = round(safeDiv(touching[touching.length - 1].high - touching[touching.length - 1].low, atr5m), 3);
  const evidence = [
    `Relative volume (same session window): ${relativeVolume ?? "unavailable"}`,
    `Last interacting 5m candle body: ${displacementAtr} ATR (range ${rangeAtr} ATR)`,
    `Interacting candles in window: ${touching.length}`,
  ];

  const rvOk = relativeVolume !== null && relativeVolume >= ENGINE_CONFIG.volume.absorptionRvThreshold;
  const dispOk = displacementAtr !== null && displacementAtr <= ENGINE_CONFIG.volume.absorptionMaxDisplacementAtr;

  if (rvOk && dispOk && touching.length >= 2) {
    return {
      classification: "probable_absorption",
      relativeVolume,
      displacementAtr,
      repeatedAttempts: touching.length,
      detail: `Elevated relative volume (${relativeVolume}) with limited displacement (${displacementAtr} ATR) across ${touching.length} interacting candles — classified as probable absorption, not proof of institutional activity`,
      evidence,
    };
  }
  if (rvOk && displacementAtr !== null && displacementAtr > ENGINE_CONFIG.volume.absorptionMaxDisplacementAtr) {
    return {
      classification: "probable_rejection",
      relativeVolume,
      displacementAtr,
      repeatedAttempts: touching.length,
      detail: `High relative volume (${relativeVolume}) with strong displacement (${displacementAtr} ATR) — reads as aggressive pressure rather than absorption`,
      evidence,
    };
  }
  if (!rvOk && dispOk) {
    return {
      classification: "high_volume_no_displacement",
      relativeVolume,
      displacementAtr,
      repeatedAttempts: touching.length,
      detail: "Limited displacement but relative volume is not elevated — a narrow candle alone does not prove absorption",
      evidence,
    };
  }
  return {
    classification: "insufficient_evidence",
    relativeVolume,
    displacementAtr,
    repeatedAttempts: touching.length,
    detail: "Absorption evidence incomplete: requires elevated relative volume plus limited displacement plus repeated attempts",
    evidence,
  };
}

/* =========================================================== MODULE 7 ====
   Data quality & confidence. Confidence describes evidence completeness and
   reliability — it is never an uncalibrated probability of rejection.
   ========================================================================= */

export type QualityInput = {
  spotQuoteAgeMs: number | null;
  futuresQuoteAgeMs: number | null;
  chainAgeMs: number | null;
  depthAgeMs: number | null;
  candleIntervals: Array<{ timeframe: string; completed: number; missing: number; lastAgeMs: number | null }>;
  basisSkewMs: number | null;
  basisSamples: number;
  oiObservationIntervalMs: number | null;
  greeksAvailable: boolean;
  instrumentMappingOk: boolean;
  sessionComplete: boolean;
  contractValid: boolean;
};

function band(ageMs: number | null, fresh: number, delayed: number): Freshness {
  if (ageMs === null) return "missing";
  if (ageMs <= fresh) return "fresh";
  if (ageMs <= delayed) return "delayed";
  return "stale";
}

export function buildDataQuality(input: QualityInput): DataQualityReport {
  const checks: DataQualityReport["checks"] = [];
  const F = ENGINE_CONFIG.freshness;

  const spotFresh = band(input.spotQuoteAgeMs, F.quoteMaxAgeMs, F.quoteMaxAgeMs * 4);
  const futFresh = band(input.futuresQuoteAgeMs, F.quoteMaxAgeMs, F.quoteMaxAgeMs * 4);
  const chainFresh = band(input.chainAgeMs, ENGINE_CONFIG.options.chainMaxAgeMs / 2, ENGINE_CONFIG.options.chainMaxAgeMs);

  checks.push({
    name: "Spot quote timestamp",
    status: spotFresh === "fresh" ? "pass" : spotFresh === "missing" ? "fail" : "warn",
    detail: input.spotQuoteAgeMs === null ? "No spot quote timestamp available" : `Spot quote age ${Math.round(input.spotQuoteAgeMs / 1000)}s (${spotFresh})`,
  });
  checks.push({
    name: "Futures quote timestamp",
    status: futFresh === "fresh" ? "pass" : futFresh === "missing" ? "warn" : "warn",
    detail: input.futuresQuoteAgeMs === null ? "No futures contract resolved or no futures quote" : `Futures quote age ${Math.round(input.futuresQuoteAgeMs / 1000)}s (${futFresh})`,
  });
  checks.push({
    name: "Option-chain snapshot timestamp",
    status: chainFresh === "fresh" ? "pass" : chainFresh === "missing" ? "warn" : "warn",
    detail: input.chainAgeMs === null ? "No option-chain snapshot available" : `Option-chain age ${Math.round(input.chainAgeMs / 1000)}s (${chainFresh})`,
  });
  checks.push({
    name: "Market depth timestamp",
    status: input.depthAgeMs === null ? "warn" : input.depthAgeMs <= F.depthMaxAgeMs ? "pass" : "warn",
    detail: input.depthAgeMs === null ? "No depth observation available" : `Depth age ${Math.round(input.depthAgeMs / 1000)}s`,
  });
  for (const c of input.candleIntervals) {
    checks.push({
      name: `${c.timeframe} candle completeness`,
      status: c.completed === 0 ? "fail" : c.missing > 5 ? "warn" : "pass",
      detail: `${c.completed} completed candles, ${c.missing} missing intervals, last age ${
        c.lastAgeMs === null ? "unavailable" : `${Math.round(c.lastAgeMs / 60000)}m`
      }`,
    });
  }
  checks.push({
    name: "Futures basis stability",
    status: input.basisSkewMs === null ? "warn" : input.basisSkewMs <= ENGINE_CONFIG.basis.maxTimestampSkewMs ? "pass" : "warn",
    detail: input.basisSkewMs === null
      ? "Basis not measurable (no synchronized spot/futures observations)"
      : `Timestamp skew ${input.basisSkewMs}ms across ${input.basisSamples} observations`,
  });
  checks.push({
    name: "OI observation cadence",
    status: input.oiObservationIntervalMs === null ? "warn" : "pass",
    detail: input.oiObservationIntervalMs === null
      ? "No repeated OI observations — rolling OI velocity cannot be published"
      : `Median OI observation interval ${Math.round(input.oiObservationIntervalMs / 1000)}s`,
  });
  checks.push({
    name: "Option Greeks availability",
    status: input.greeksAvailable ? "pass" : "warn",
    detail: input.greeksAvailable ? "Delta/Gamma/Theta/Vega/IV present in option-chain response" : "Greeks missing — premium reaction residual and gamma mode are reduced-confidence",
  });
  checks.push({
    name: "Instrument mapping",
    status: input.instrumentMappingOk ? "pass" : "fail",
    detail: input.instrumentMappingOk ? "Spot/futures/option contracts resolved from instrument master" : "Instrument master resolution incomplete",
  });
  checks.push({
    name: "Session completeness",
    status: input.sessionComplete ? "pass" : "warn",
    detail: input.sessionComplete ? "Session profile reset and session candles present" : "Session data incomplete or market closed",
  });
  checks.push({
    name: "Contract validity",
    status: input.contractValid ? "pass" : "fail",
    detail: input.contractValid ? "Active (non-expired) contracts in use" : "No active contract for the requested expiry",
  });

  const scoreOf = (freshness: Freshness, weightIfFresh = 100) =>
    freshness === "fresh" ? weightIfFresh : freshness === "delayed" ? 60 : freshness === "stale" ? 25 : 0;

  const paCoverage =
    input.candleIntervals.reduce((s, c) => s + (c.completed === 0 ? 0 : c.missing > 5 ? 60 : 100), 0) /
    Math.max(1, input.candleIntervals.length);
  const optionsCoverage = (scoreOf(chainFresh) + (input.greeksAvailable ? 100 : 40) + (input.oiObservationIntervalMs ? 100 : 0)) / 3;
  const futuresCoverage = input.futuresQuoteAgeMs === null ? 0 : scoreOf(futFresh);
  const mappingCoverage =
    (input.basisSkewMs !== null && input.basisSkewMs <= ENGINE_CONFIG.basis.maxTimestampSkewMs ? 100 : input.basisSkewMs !== null ? 50 : 0) *
    (input.basisSamples >= ENGINE_CONFIG.basis.minSamples ? 1 : 0.6);

  const overall = (paCoverage + optionsCoverage + futuresCoverage + mappingCoverage) / 4;

  return {
    overallCoverage: round(overall, 1),
    priceActionQuality: {
      coverage: round(paCoverage, 1),
      freshness: spotFresh,
      detail: `Multi-timeframe candles: ${input.candleIntervals.map((c) => `${c.timeframe}=${c.completed}`).join(", ")}`,
    },
    optionsQuality: {
      coverage: round(optionsCoverage, 1),
      freshness: chainFresh,
      detail: input.greeksAvailable ? "OI + Greeks + premiums available" : "OI available, Greeks partial/missing",
    },
    futuresQuality: {
      coverage: round(futuresCoverage, 1),
      freshness: futFresh,
      detail: input.futuresQuoteAgeMs === null ? "No futures observations" : "Futures quotes streaming/polling",
    },
    mappingQuality: {
      coverage: round(mappingCoverage, 1),
      freshness: spotFresh === "fresh" && futFresh === "fresh" ? "fresh" : "delayed",
      detail: `Basis samples ${input.basisSamples}, skew ${input.basisSkewMs ?? "unavailable"}ms`,
    },
    checks,
  };
}
