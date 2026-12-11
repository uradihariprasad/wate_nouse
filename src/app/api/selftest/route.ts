import { atr, cluster, clusterTolerance, safeDiv, validateCandles, type Candle } from "@/lib/engine/core";
import { parseUpstoxTimestamp, isMarketOpen } from "@/lib/time";
import { ENGINE_CONFIG } from "@/lib/config";
import { buildZones, detectSwings, detectEqualLevels, generateCandidates, buildStructuralAnchors } from "@/lib/engine/priceAction";
import { istDateString } from "@/lib/time";
import { parseInstrumentMaster, expiryToDateString } from "@/lib/upstox/instruments";
import { parseV3Quote, parseV2Quote, parseOptionChainEnvelope, resample } from "@/lib/upstox/marketData";
import { computeBasis, mapFuturesLevel, computeOiMetrics, computePremiumResidual, orderBookImbalance, classifyOi } from "@/lib/engine/derivatives";
import { buildVolumeProfile, detectAbsorption, buildDataQuality, computeRelativeVolume } from "@/lib/engine/analytics";
import { evaluateReaction, detectBreakAndSweep, evaluateTrend, scoreLevel, selectLevels } from "@/lib/engine/scoring";
import { buildTimestampMappedSpotProfile } from "@/lib/engine/futuresSpotProfile";
import { buildBuyerSellerControl } from "@/lib/engine/buyerSellerControl";
import { classifyOptionPositions, classifyFuturesPosition, computeStrikeScores, depthImbalance, buildTradeCandidate } from "@/lib/engine/advancedIntelligence";
import type { QuoteObservation } from "@/lib/engine/store";
import { aggregateIntradayCandles, mergeFormingCandle } from "@/lib/chart/timeframes";
import { normalizeFeedMessage } from "@/lib/upstox/feed";

export const dynamic = "force-dynamic";

/** Deterministic, repeatable price path (test fixture, never used as market data). */
function series(points: Array<[number, number, number, number]>, startMs: number, stepMs = 300_000, volume = 1000): Candle[] {
  return points.map((p, i) => ({
    time: startMs + i * stepMs,
    open: p[0],
    high: p[1],
    low: p[2],
    close: p[3],
    volume,
    openInterest: null,
  }));
}

type Check = { name: string; passed: boolean; detail: string };

export async function GET() {
  const checks: Check[] = [];
  const t = (name: string, passed: boolean, detail: string) => checks.push({ name, passed, detail });
  const start = Date.UTC(2024, 4, 6, 3, 45); // 09:15 IST

  /* ---- ATR ---- */
  const atrCandles = series(
    [
      [100, 102, 99, 101],
      [101, 103, 100, 102],
      [102, 104, 101, 103],
      [103, 105, 102, 104],
      [104, 106, 103, 105],
      [105, 107, 104, 106],
      [106, 108, 105, 107],
      [107, 109, 106, 108],
      [108, 110, 107, 109],
      [109, 111, 108, 110],
      [110, 112, 109, 111],
      [111, 113, 110, 112],
      [112, 114, 111, 113],
      [113, 115, 112, 114],
      [114, 116, 113, 115],
    ],
    start,
  );
  const atrValue = atr(atrCandles, 14);
  t("ATR(14) computes from completed candles", atrValue !== null && Math.abs((atrValue as number) - 3) < 1e-6, `ATR=${atrValue} (expected 3: TR=max(3,|102-101|,|99-101|) for every candle)`);

  /* ---- swing detection + no repaint ---- */
  const swingCandles = series(
    [
      [100, 100.4, 99.6, 100.2],
      [100.2, 100.6, 99.8, 100.4],
      [100.4, 101.2, 100.2, 101.0],
      [101.0, 103.0, 100.9, 102.6], // candidate pivot high
      [102.6, 102.8, 101.4, 101.6],
      [101.6, 101.8, 100.6, 100.8],
      [100.8, 101.2, 100.4, 101.0],
    ],
    start,
  );
  const atrSwing = atr(swingCandles, 5) ?? 1;
  const swings = detectSwings(swingCandles, "5m", atrSwing);
  const swingHigh = swings.find((s) => s.kind === "high" && s.price === 103.0);
  t("Confirmed fractal swing high with 2 completed right-side candles", Boolean(swingHigh), swingHigh ? `pivot 103.0 confirmed, displacement ${swingHigh.displacementRatio}` : "no swing high detected");
  const swingsAgain = detectSwings(swingCandles.slice(0, 5), "5m", atrSwing);
  const repainted = swingsAgain.find((s) => s.kind === "high" && s.price === 103.0);
  t("Swing does not repaint before right-side confirmation completes", !repainted, repainted ? "pivot detected without confirmation — invalid" : "pivot correctly absent before confirmation");

  /* ---- zones ---- */
  const zones = buildZones(swingCandles, swings, "5m", atrSwing);
  const supply = zones.find((z) => z.kind === "resistance" && z.anchor === 103.0);
  t("Supply zone = [BodyTop, UpperWickHigh]", Boolean(supply && supply.zoneLow === 102.6 && supply.zoneHigh === 103.0), supply ? `zone ${supply.zoneLow}–${supply.zoneHigh}` : "zone missing");

  /* ---- equal highs/lows ---- */
  const equalCandles = series(
    [
      [100, 100.2, 99.8, 100.0],
      [100.0, 101.0, 99.9, 100.8],
      [100.8, 101.6, 100.6, 101.4],
      [101.4, 101.7, 101.2, 101.5], // pivot 1
      [101.5, 101.6, 100.8, 101.0],
      [101.0, 101.2, 100.6, 100.8],
      [100.8, 101.0, 100.4, 100.6],
      [100.6, 100.9, 100.4, 100.8],
      [100.8, 101.7, 100.7, 101.6],
      [101.6, 101.72, 101.3, 101.5], // pivot 2 near 101.7
      [101.5, 101.6, 101.0, 101.2],
      [101.2, 101.3, 100.9, 101.0],
    ],
    start,
  );
  const equalSwings = detectSwings(equalCandles, "5m", 0.5);
  const equals = detectEqualLevels(equalSwings, "5m", 101.5, 0.5);
  t("Equal highs/lows detected within volatility-normalized tolerance", equals.some((e) => e.pivots >= 2), `${equals.length} equal level(s) with tolerance ${equals[0]?.tolerance ?? "n/a"}`);

  /* ---- clustering ---- */
  const cmp = 101.5;
  const tol = clusterTolerance(cmp, 0.5);
  const grouped = cluster(
    [
      { anchor: 101.5 },
      { anchor: 101.52 },
      { anchor: 103.0 },
    ],
    tol,
  );
  t("Nearby candidates cluster to avoid double counting confluence", grouped.length === 2, `${grouped.length} clusters from 3 candidates (tolerance ${tol})`);

  /* ---- candle validation ---- */
  const dupCandles = [...series([[1, 2, 0.5, 1.5]], start), ...series([[1, 2, 0.5, 1.5]], start)];
  const validated = validateCandles(dupCandles, "1m", start + 30_000);
  t("Duplicate candles suppressed and forming candle separated", validated.duplicatesRemoved === 1 && validated.formingCandle !== null, `duplicates removed ${validated.duplicatesRemoved}, forming ${validated.formingCandle ? "yes" : "no"}`);

  const gapCandles = series(
    [
      [1, 2, 0.5, 1.5],
      [1.5, 2.5, 1.2, 2.0],
    ],
    start,
    1_200_000,
  );
  const gapped = validateCandles(gapCandles, "1m", start + 2_400_000);
  t("Missing intervals accounted for, never back-filled", gapped.missingIntervals === 19, `missing intervals ${gapped.missingIntervals}`);

  /* ---- basis mapping ---- */
  const basis = computeBasis(
    [
      { spotLtp: 22000, futuresLtp: 22060, spotTimestamp: 0, futuresTimestamp: 0, capturedAt: 0 },
      { spotLtp: 22010, futuresLtp: 22070, spotTimestamp: 5000, futuresTimestamp: 5000, capturedAt: 5000 },
    ],
    { tradingsymbol: "NIFTYFUT", expiry: "2024-05-30", rolloverWindow: false },
  );
  t("Basis = Futures − Spot on synchronized timestamps", basis.basis === 60, `basis ${basis.basis}`);
  const mapped = mapFuturesLevel(22260, basis.basis);
  t("Futures level maps into spot terms via the current basis", mapped === 22200, `futures 22260 → spot ${mapped}`);

  /* ---- OI velocity from timestamped snapshots ---- */
  const oiSnaps = [
    { capturedAt: 0, sourceTimestamp: 0, strike: 22000, optionType: "CE" as const, oi: 1000, prevOi: null, ltp: 120, prevClose: 118, iv: 12, delta: 0.5, gamma: 0.001, theta: -3, vega: 8, volume: 100, bidPrice: 119, askPrice: 121, bidQty: 10, askQty: 12 },
    { capturedAt: 300_000, sourceTimestamp: 300_000, strike: 22000, optionType: "CE" as const, oi: 1400, prevOi: 1000, ltp: 124, prevClose: 118, iv: 12.5, delta: 0.52, gamma: 0.001, theta: -3, vega: 8, volume: 150, bidPrice: 123, askPrice: 125, bidQty: 8, askQty: 15 },
    { capturedAt: 900_000, sourceTimestamp: 900_000, strike: 22000, optionType: "CE" as const, oi: 1600, prevOi: 1400, ltp: 126, prevClose: 118, iv: 13, delta: 0.53, gamma: 0.001, theta: -3, vega: 8, volume: 90, bidPrice: 125, askPrice: 127, bidQty: 8, askQty: 15 },
  ];
  const oiMetrics = computeOiMetrics(oiSnaps);
  const ce = oiMetrics.metrics.find((m) => m.optionType === "CE");
  t("Rolling 5m OI change from timestamped snapshots", ce?.change5m === 200, `5m ΔOI ${ce?.change5m}`);
  t("1m OI velocity withheld when provider cadence is coarser than 60s", !oiMetrics.cadenceSufficientFor1m && ce?.change1m === null, `cadence ${oiMetrics.observationIntervalMs}ms, 1m Δ ${ce?.change1m}`);

  /* ---- premium residual ---- */
  const residual = computePremiumResidual({
    prev: oiSnaps[0],
    curr: oiSnaps[2],
    spotPrev: 22000,
    spotCurr: 22040,
    now: 950_000,
  });
  t("Premium residual uses Δ, Γ, Vega, Θ with disclosed units", residual.valid && residual.greeksUsed.includes("delta"), `residual ${residual.residual} using ${residual.greeksUsed.join("+")}`);

  /* ---- order-book imbalance ---- */
  t("Order-book imbalance = (TBQ−TSQ)/(TBQ+TSQ)", orderBookImbalance(700, 300) === 0.4, `imbalance ${orderBookImbalance(700, 300)}`);

  /* ---- OI interpretation matrix ---- */
  t("OI classification stays heuristic and flags ambiguity", classifyOi({ oiChange: 100, premiumChange: 10, underlyingChange: -5, ivChange: 0 }) === "ambiguous", classifyOi({ oiChange: 100, premiumChange: 10, underlyingChange: -5, ivChange: 0 }));

  /* ---- volume profile ---- */
  const profileCandles = series(
    Array.from({ length: 30 }, (_, i) => {
      const base = 100 + (i % 10);
      return [base, base + 1, base - 1, base + 0.5] as [number, number, number, number];
    }),
    start,
    300_000,
    5000,
  );
  const profile = buildVolumeProfile(profileCandles, istDateStringFix(start));
  t("Volume profile computes POC/VAH/VAL with a disclosed methodology", Boolean(profile && profile.poc !== null && (profile.vah as number) >= (profile.poc as number) && (profile.val as number) <= (profile.poc as number)), profile ? `POC ${profile.poc} VAH ${profile.vah} VAL ${profile.val}` : "no profile");
  t("Session profile does not mix prior sessions", buildVolumeProfile(profileCandles, "1999-01-01") === null, "profile for an unrelated session date is null");

  /* ---- futures-to-spot timestamp mapping ---- */
  const spotMapCandles = Array.from({length:24},(_,i)=>({time:start+i*60_000,open:22000+i,high:22002+i,low:21999+i,close:22001+i,volume:1000,openInterest:null}));
  const futuresMapCandles = spotMapCandles.map(c=>({...c,open:c.open+50,high:c.high+50,low:c.low+50,close:c.close+50}));
  const mappedProfile = buildTimestampMappedSpotProfile({futures:futuresMapCandles,spot:spotMapCandles,sessionDate:istDateStringFix(start),maxSkewMs:60_000,minMatches:10});
  t("Futures profile maps each candle with its own synchronized basis",mappedProfile.available && mappedProfile.matched===24 && Math.abs((mappedProfile.mappedCandles[0]?.close ?? 0)-spotMapCandles[0].close)<1e-8,`${mappedProfile.matched} mapped candles; first mapped close ${mappedProfile.mappedCandles[0]?.close}`);
  const unmappedProfile = buildTimestampMappedSpotProfile({futures:futuresMapCandles,spot:[],sessionDate:istDateStringFix(start)});
  t("Mapped profile is disabled without synchronized spot reference",!unmappedProfile.available && unmappedProfile.quality==="unavailable",unmappedProfile.reason);

  /* ---- chart timeframe aggregation ---- */
  const oneMinute = Array.from({length:6},(_,i)=>({time:start+i*60_000,open:100+i,high:101+i,low:99+i,close:100.5+i,volume:10}));
  const twoMinute = aggregateIntradayCandles(oneMinute,2);
  const threeMinute = aggregateIntradayCandles(oneMinute,3);
  t("2-minute candles aggregate from the 09:15 IST session anchor",twoMinute.length===3 && twoMinute[0].time===start && twoMinute[0].volume===20,`${twoMinute.length} two-minute bars; first volume ${twoMinute[0]?.volume}`);
  t("3-minute candles aggregate correct OHLC and volume",threeMinute.length===2 && threeMinute[0].high===103 && threeMinute[0].low===99 && threeMinute[0].volume===30,`${threeMinute.length} three-minute bars; first range ${threeMinute[0]?.low}-${threeMinute[0]?.high}`);
  const thirtyMinutes = Array.from({length:30},(_,i)=>({time:start+i*60_000,open:100+i,high:102+i,low:99+i,close:101+i,volume:10}));
  const timeframeCounts = ([1,2,3,5,10,15] as const).map((tf)=>({tf,count:aggregateIntradayCandles(thirtyMinutes,tf).length}));
  t("All six chart timeframes aggregate with 09:15 IST alignment",timeframeCounts.every(x=>x.count===30/x.tf) && [1,2,3,5,10,15].every(tf=>aggregateIntradayCandles(thirtyMinutes,tf as 1|2|3|5|10|15)[0]?.time===start),timeframeCounts.map(x=>`${x.tf}m=${x.count}`).join(", "));
  const backendResampled = resample(thirtyMinutes.map(c=>({...c,openInterest:1000+c.time})),5);
  t("Backend resampling is 09:15 IST anchored and carries latest bucket OI",backendResampled.length===6 && backendResampled[0]?.timestamp===new Date(start).toISOString() && backendResampled[0]?.openInterest===1000+start+4*60_000,`${backendResampled.length} bars; first=${backendResampled[0]?.timestamp}; OI=${backendResampled[0]?.openInterest}`);
  const mergedForming=mergeFormingCandle(twoMinute,{time:start+6*60_000,open:106,high:108,low:105,close:107,volume:5},2);
  t("Live forming candle updates its current selected timeframe bucket",mergedForming.length===4 && mergedForming[3].close===107,`forming bucket close ${mergedForming[3]?.close}`);

  /* ---- buyer/seller control evidence ---- */
  const quoteObs = (key:string,at:number,ltp:number,oi:number,bid:number,ask:number) => ({capturedAt:at,sourceTimestamp:at,quote:{instrumentKey:key,ltp,change:ltp-100,open:100,high:ltp,low:100,prevClose:100,volume:10000,oi,avgPrice:ltp,lastQty:null,bidLevels:[],askLevels:[],totalBidQty:bid,totalAskQty:ask,lastTradeTimestamp:new Date(at),networkTimestamp:new Date(at),source:"selftest",raw:{}} as unknown as QuoteObservation["quote"]});
  const control = buildBuyerSellerControl({spot:[0,1,2,3].map(i=>quoteObs("SPOT",start+i*10_000,100+i*0.2,0,700,300)),futures:[0,1,2,3].map(i=>quoteObs("FUT",start+i*10_000,150+i*0.3,1000+i*100,700,300)),oi:[],now:start+40_000});
  t("Buyer–Seller control uses observed pillars and publishes evidence coverage",control.buyer!==null && control.seller!==null && control.control!==null && control.coverage>0 && control.buyer>control.seller,`buyer ${control.buyer}, seller ${control.seller}, coverage ${control.coverage}%`);
  const noEvidence = buildBuyerSellerControl({spot:[],futures:[],oi:[],now:start});
  t("Buyer–Seller control stays unavailable when evidence is missing",noEvidence.buyer===null && noEvidence.seller===null && noEvidence.control===null,"No fabricated oscillator values");

  /* ---- CE/PE writing, buying and unwinding classification ---- */
  const optionCases = [
    ["CE buying", "CE" as const, 2, 100, "call_buying_candidate"],
    ["CE writing", "CE" as const, -2, 100, "call_writing_candidate"],
    ["CE short covering", "CE" as const, 2, -100, "call_short_covering_candidate"],
    ["CE long unwinding", "CE" as const, -2, -100, "call_long_unwinding_candidate"],
    ["PE buying", "PE" as const, 2, 100, "put_buying_candidate"],
    ["PE writing", "PE" as const, -2, 100, "put_writing_candidate"],
    ["PE short covering", "PE" as const, 2, -100, "put_short_covering_candidate"],
    ["PE long unwinding", "PE" as const, -2, -100, "put_long_unwinding_candidate"],
  ] as const;
  for (const [name,type,premiumDelta,oiDelta,expected] of optionCases) {
    const classified = classifyOptionPositions([
      { ...oiSnaps[0], strike:22000, optionType:type, capturedAt:0, oi:1000, ltp:100 },
      { ...oiSnaps[0], strike:22000, optionType:type, capturedAt:300_000, oi:1000+oiDelta, ltp:100+premiumDelta },
    ],300_000)[0];
    t(`${name} classification`,classified?.action===expected,`classified ${classified?.action ?? "none"}`);
  }
  const futureCases = [
    [1,1,"long_buildup_candidate"],[-1,1,"short_buildup_candidate"],[1,-1,"short_covering_candidate"],[-1,-1,"long_unwinding_candidate"],
  ] as const;
  for (const [priceMove,oiMove,expected] of futureCases) t(`Futures ${expected}`,classifyFuturesPosition(priceMove,oiMove,100,true).position===expected,`classification ${classifyFuturesPosition(priceMove,oiMove,100,true).position}`);
  const scoredStrikes=computeStrikeScores([
    {strike:22000,optionType:"CE",action:"call_writing_candidate",oi:1800,oiChange:300,oiChangePct:20,premiumChange:-5,premiumChangePct:-8,volume:100,iv:12,confidence:90,coverage:100,evidence:[]},
    {strike:22000,optionType:"PE",action:"put_writing_candidate",oi:2200,oiChange:500,oiChangePct:30,premiumChange:-4,premiumChangePct:-7,volume:120,iv:13,confidence:90,coverage:100,evidence:[]},
  ],"bullish");
  t("Strike score exposes OI ratio + OI change + PCR + cross-check components",scoredStrikes.length===2&&scoredStrikes.every(x=>Math.abs(x.score-(x.scoreBreakdown.oiRatio!+x.scoreBreakdown.changeOi!+x.scoreBreakdown.pcr!+x.scoreBreakdown.crossCheck))<0.11),`scores ${scoredStrikes.map(x=>x.score).join(", ")}`);
  t("Depth imbalance is normalized and bounded",depthImbalance(60,40)===0.2,`imbalance ${depthImbalance(60,40)}`);
  const candidateTrade=buildTradeCandidate({symbol:"TEST",price:100,atr:2,direction:"bullish",futures:classifyFuturesPosition(1,100,100,true),buyer:90,seller:20,support:98,resistance:104,optionRows:[{strike:100,optionType:"CE",action:"call_buying_candidate",oi:1000,oiChange:100,oiChangePct:10,premiumChange:2,premiumChangePct:5,volume:100,iv:20,confidence:90,coverage:90,evidence:[]}],volumeConfirmed:true});
  t("Trade Finder requires validated evidence and structural invalidation",Boolean(candidateTrade&&candidateTrade.invalidation===98&&candidateTrade.riskReward!==null),candidateTrade?`score ${candidateTrade.score}, R:R ${candidateTrade.riskReward}`:"candidate withheld");

  /* ---- relative volume + absorption ---- */
  const prior = series(Array.from({ length: 375 }, () => [100, 101, 99, 100.2] as [number, number, number, number]), start - 86_400_000, 60_000, 1000);
  const session = series(Array.from({ length: 30 }, () => [100, 100.4, 99.8, 100.1] as [number, number, number, number]), start, 60_000, 4000);
  const rv = computeRelativeVolume(session, prior);
  const absorption = detectAbsorption({ recentCandles: session.slice(-6), zoneHigh: 100.4, zoneLow: 99.8, atr5m: 0.6, relativeVolume: rv });
  t("Absorption requires RV + limited displacement + repeated attempts", absorption.classification === "probable_absorption", `${absorption.classification} (RV ${rv})`);
  const rejectionCase = detectAbsorption({ recentCandles: [series([[100, 104, 99.8, 103.8]], start)[0]], zoneHigh: 100.4, zoneLow: 99.8, atr5m: 0.6, relativeVolume: 2.4 });
  t("High RV with large displacement is not classified as absorption", rejectionCase.classification === "probable_rejection", rejectionCase.classification);

  /* ---- scoring + missing data ---- */
  const candidate = {
    id: "test-level",
    kind: "resistance" as const,
    originType: "supply_zone" as const,
    anchor: 103.0,
    zoneHigh: 103.0,
    zoneLow: 102.6,
    singlePrice: false,
    timeframe: "5m" as const,
    originTime: new Date(start).toISOString(),
    impulseAtr: 0.8,
    displacementValidated: true,
    tests: 2,
    lastTestAt: new Date(start + 600_000).toISOString(),
    bounceEfficiency: 0.6,
    confluence: ["equal_highs@5m"],
    timeframeRank: 2,
  };
  const reaction = evaluateReaction({ level: candidate, m5: swingCandles, atr5m: atrSwing, atr1m: 1, cmp: 101.5 });
  const scored = scoreLevel({
    level: candidate,
    cmp: 101.5,
    atr5m: atrSwing,
    reaction,
    options: null,
    futuresImbalance: null,
    futuresImbalanceAgeMs: null,
    profile,
    profileSourceLabel: "test",
    absorption: null,
    relativeVolume: null,
    buyerSellerScore: 70,
    buyerSellerEvidence: ["buyer control confirmed"],
    futuresPositionScore: 65,
    futuresPositionLabel: "long_buildup_candidate",
    futuresEvidence: ["price and OI rising"],
    now: start + 900_000,
  });
  t("Score never exceeds 100 and missing pillars reduce coverage", scored.score.base <= 100 && scored.score.pillars.options.coverage === 0 && scored.score.coverage < 100, `base ${scored.score.base}, options coverage ${scored.score.pillars.options.coverage}%, overall ${scored.score.coverage}%`);
  t("Unavailable evidence contributes zero points, not fabricated strength", scored.score.pillars.options.awarded === 0, `options awarded ${scored.score.pillars.options.awarded}`);
  t("Dynamic S/R scoring weights sum to exactly 100", scored.score.pillars.pa.max + scored.score.pillars.reaction.max + scored.score.pillars.buyerSeller.max + scored.score.pillars.options.max + scored.score.pillars.futures.max + scored.score.pillars.volume.max === 100, `PA ${scored.score.pillars.pa.max} + reaction ${scored.score.pillars.reaction.max} + buyer/seller ${scored.score.pillars.buyerSeller.max} + options ${scored.score.pillars.options.max} + futures ${scored.score.pillars.futures.max} + volume ${scored.score.pillars.volume.max}`);
  t("Dynamic S/R score includes Buyer/Seller and Futures evidence", scored.score.pillars.buyerSeller.awarded > 0 && scored.score.pillars.futures.awarded > 0, `buyer/seller ${scored.score.pillars.buyerSeller.awarded}; futures ${scored.score.pillars.futures.awarded}`);

  /* ---- trend hysteresis ---- */
  const stableTrend = evaluateTrend([{ score: 50 }, { score: 51 }], 52);
  const strengthening = evaluateTrend([{ score: 44 }, { score: 46 }, { score: 48 }, { score: 50 }], 54);
  t("Trend hysteresis requires ±4 with persistence", stableTrend.trend === "stable" && strengthening.trend === "strengthening", `stable: ${stableTrend.basis} | strengthening: ${strengthening.basis}`);

  /* ---- break + sweep ---- */
  const breakCandles = series(
    [
      [101, 102.4, 100.8, 102.2],
      [102.2, 103.6, 102.0, 103.4], // close beyond resistance zone
      [103.4, 104.0, 103.0, 103.8], // follow-through
      [103.8, 104.2, 103.2, 104.0],
    ],
    start,
  );
  const breakResult = detectBreakAndSweep({ level: candidate, m5: breakCandles, m1: breakCandles, atr5m: 1.0, atr1m: 1.0, relativeVolume: 1.8, vwap: 101.5 });
  t("Confirmed break requires completed close + penetration + follow-through", breakResult.break === "confirmed", `${breakResult.break} penetration ${breakResult.breakPenetrationAtr}`);
  const sweepCandles = series(
    [
      [101, 103.6, 100.9, 102.4], // wick beyond zone, close back inside
      [102.4, 102.6, 101.4, 101.8],
      [101.8, 102.0, 101.2, 101.6],
    ],
    start,
  );
  const sweepResult = detectBreakAndSweep({ level: candidate, m5: sweepCandles, m1: sweepCandles, atr5m: 1.0, atr1m: 1.0, relativeVolume: 1.2, vwap: 101.5 });
  t("Liquidity sweep classified from wick + close-back-inside evidence", sweepResult.sweep !== "none", sweepResult.sweep);

  /* ---- selection: never fabricate ---- */
  const selection = selectLevels(
    [{ id: "r1", kind: "resistance", anchor: 103.0, score: scored.score, timeframe: "5m", originTime: candidate.originTime, state: { lifecycle: "active" } }],
    102.0,
  );
  t("Slots stay empty when structure does not provide levels", selection.slots[0].levelId === null && selection.slots[1].levelId === null && selection.slots[2].levelId === "r1", selection.slots.map((s) => `${s.role}=${s.levelId ?? "none"}`).join(", "));

  /* ---- structural anchors: opening range not finalised early ---- */
  const anchors = buildStructuralAnchors([], swingCandles, new Date(start + 5 * 60_000));
  t("Opening Range not finalised before 09:30 IST", anchors.openingRangeComplete === false && anchors.orh === null, `ORH ${anchors.orh} complete=${anchors.openingRangeComplete}`);

  /* ---- data quality ---- */
  const dq = buildDataQuality({
    spotQuoteAgeMs: 1000,
    futuresQuoteAgeMs: 1000,
    chainAgeMs: null,
    depthAgeMs: null,
    candleIntervals: [{ timeframe: "5m", completed: 100, missing: 0, lastAgeMs: 60_000 }],
    basisSkewMs: 1000,
    basisSamples: 10,
    oiObservationIntervalMs: null,
    greeksAvailable: false,
    instrumentMappingOk: true,
    sessionComplete: true,
    contractValid: true,
  });
  t("Missing option-chain data lowers coverage instead of being ignored", (dq.overallCoverage ?? 0) < 100 && dq.optionsQuality.freshness === "missing", `overall ${dq.overallCoverage}%`);

  t("safeDiv guards division", safeDiv(1, 0) === null, `safeDiv(1,0)=${safeDiv(1, 0)}`);

  /* ---- cadence contract: 10s evaluation decoupled from 10min structural scan ---- */
  const sc = ENGINE_CONFIG.scheduler;
  t(
    "Evaluation cycle is 10 seconds in every market condition",
    sc.evaluationIntervalMs === 10_000,
    `evaluationIntervalMs=${sc.evaluationIntervalMs}`,
  );
  t(
    "Structural scan is 10 minutes and never runs on the 10s cycle",
    sc.structuralScanMs === 600_000 && sc.structuralScanMs > sc.evaluationIntervalMs * 30,
    `structuralScanMs=${sc.structuralScanMs} (evaluation ${sc.evaluationIntervalMs}ms)`,
  );
  t(
    "Live intraday top-up refreshes on the 10 s cycle and never as slowly as the structural scan",
    sc.recentCandleRefreshMs >= sc.evaluationIntervalMs && sc.recentCandleRefreshMs < sc.structuralScanMs,
    `recentCandleRefreshMs=${sc.recentCandleRefreshMs} (evaluation ${sc.evaluationIntervalMs}ms, structural ${sc.structuralScanMs}ms)`,
  );

  /* ---- forming candle is separated from completed candles ---- */
  const liveCandles = series(
    [
      [100, 101, 99.5, 100.8],
      [100.8, 102, 100.4, 101.6],
    ],
    start,
  );
  const liveValidation = validateCandles(liveCandles, "5m", liveCandles[1].time + 60_000);
  t(
    "Live-forming candle is withheld from structural input",
    liveValidation.formingCandle !== null && liveValidation.completedCandles.length === 1 && liveValidation.formingCandle.time === liveCandles[1].time,
    `completed=${liveValidation.completedCandles.length}, forming=${liveValidation.formingCandle ? new Date(liveValidation.formingCandle.time).toISOString() : "none"}`,
  );

  /* ---- structural anchors: PDH/PDL/PDC must resolve from the prior IST session ---- */
  const todayIst = istDateString(new Date(start));
  const dayMs = 86_400_000;
  const dailyFixtures: Candle[] = [
    { time: start - 3 * dayMs, open: 100, high: 110, low: 98, close: 105, volume: 1, openInterest: null },
    { time: start - 2 * dayMs, open: 105, high: 120, low: 104, close: 118, volume: 1, openInterest: null },
    { time: start - 1 * dayMs, open: 118, high: 130, low: 112, close: 125, volume: 1, openInterest: null },
  ];
  const anchorResult = buildStructuralAnchors(dailyFixtures, [], new Date(start));
  t(
    "Previous Day High / Low / Close resolve from the prior IST session",
    anchorResult.pdh === 130 && anchorResult.pdl === 112 && anchorResult.pdc === 125,
    `PDH=${anchorResult.pdh} PDL=${anchorResult.pdl} PDC=${anchorResult.pdc} (regression: slice(0,-0) returned [] and all three were null)`,
  );
  t(
    "Session date is reported as an IST calendar date",
    anchorResult.sessionDate === todayIst && /^\d{4}-\d{2}-\d{2}$/.test(anchorResult.sessionDate ?? ""),
    `sessionDate=${anchorResult.sessionDate}`,
  );

  /* ---- IST session filtering for day high/low and opening range ---- */
  // Two IST sessions of 1-minute candles: yesterday 09:15-09:45 and today 09:15-09:45.
  const sessionFixtures: Candle[] = [];
  for (let i = 0; i < 30; i += 1) {
    sessionFixtures.push({
      time: start - dayMs + i * 60_000,
      open: 100 + i / 10,
      high: 100.6 + i / 10,
      low: 99.4 + i / 10,
      close: 100.3 + i / 10,
      volume: 1,
      openInterest: null,
    });
  }
  for (let i = 0; i < 30; i += 1) {
    sessionFixtures.push({
      time: start + i * 60_000,
      open: 200 + i / 10,
      high: 200.6 + i / 10,
      low: 199.4 + i / 10,
      close: 200.3 + i / 10,
      volume: 1,
      openInterest: null,
    });
  }
  const sessionAnchors = buildStructuralAnchors(dailyFixtures, sessionFixtures, new Date(start + 20 * 60_000));
  t(
    "Day high / low use only the current IST session, never yesterday's",
    sessionAnchors.dayHigh !== null && sessionAnchors.dayHigh > 200 && sessionAnchors.dayLow !== null && sessionAnchors.dayLow > 199,
    `dayHigh=${sessionAnchors.dayHigh} dayLow=${sessionAnchors.dayLow} (would be ~110/99 if yesterday leaked in)`,
  );
  t(
    "Opening Range finalises only after the 09:15-09:30 window elapses",
    sessionAnchors.openingRangeComplete === true && sessionAnchors.orh !== null && sessionAnchors.orl !== null && sessionAnchors.orh <= 202.0 && sessionAnchors.orl !== null && sessionAnchors.orl >= 199.4,
    `ORH=${sessionAnchors.orh} ORL=${sessionAnchors.orl} complete=${sessionAnchors.openingRangeComplete}`,
  );
  const earlyAnchors = buildStructuralAnchors(dailyFixtures, sessionFixtures, new Date(start + 5 * 60_000));
  t(
    "Opening Range is not published before 09:30 IST",
    earlyAnchors.openingRangeComplete === false && earlyAnchors.orh === null && earlyAnchors.orl === null,
    `at 09:20 IST -> ORH=${earlyAnchors.orh} complete=${earlyAnchors.openingRangeComplete}`,
  );

  /* ---- level selection: supports must fill when structure exists below CMP ---- */
  const supportLevel = {
    id: "pdl-support",
    kind: "support" as const,
    anchor: 112,
    score: scored.score,
    timeframe: "1d" as const,
    originTime: new Date(start - dayMs).toISOString(),
    state: { lifecycle: "active" },
  };
  const selectionWithSupport = selectLevels([supportLevel], 118);
  t(
    "Immediate and Primary Support slots fill from qualified structure below CMP",
    selectionWithSupport.immediateSupport === "pdl-support" && selectionWithSupport.primarySupport === null,
    `immediateSupport=${selectionWithSupport.immediateSupport} primarySupport=${selectionWithSupport.primarySupport} (only one qualified support exists, so primary stays empty rather than being fabricated)`,
  );
  const twoSupports = selectLevels(
    [
      supportLevel,
      { id: "pdc-support", kind: "support" as const, anchor: 105, score: scored.score, timeframe: "1d" as const, originTime: new Date(start - dayMs).toISOString(), state: { lifecycle: "active" } },
    ],
    118,
  );
  t(
    "Both support slots fill when two distinct structural supports exist",
    twoSupports.immediateSupport === "pdl-support" && twoSupports.primarySupport === "pdc-support",
    `immediate=${twoSupports.immediateSupport} primary=${twoSupports.primarySupport}`,
  );

  /* ---- market-closed sessions still evaluate on the fast cycle ---- */
  const closedProbe = new Date("2026-12-06T10:00:00.000Z"); // 15:30 IST Saturday
  const openProbe = new Date(Date.UTC(2026, 11, 9, 5, 0)); // 10:30 IST Monday
  t(
    "Market phase detection distinguishes open from closed sessions",
    !isMarketOpen(closedProbe) && isMarketOpen(openProbe),
    `weekend 15:30 IST open=${isMarketOpen(closedProbe)}, weekday 10:30 IST open=${isMarketOpen(openProbe)}`,
  );

  /* ---- instrument master: real live format (JSON array, epoch-ms expiry, underlying_key) ---- */
  const liveFormatSample = JSON.stringify([
    { segment: "NSE_INDEX", name: "Nifty 50", exchange: "NSE", instrument_type: "INDEX", instrument_key: "NSE_INDEX|Nifty 50", exchange_token: "26000", trading_symbol: "NIFTY" },
    { segment: "NSE_INDEX", name: "Nifty Bank", exchange: "NSE", instrument_type: "INDEX", instrument_key: "NSE_INDEX|Nifty Bank", exchange_token: "26009", trading_symbol: "NIFTY BANK" },
    { weekly: true, segment: "NSE_FO", name: "BANKNIFTY", exchange: "NSE", expiry: 1797964199000, instrument_type: "FUT", underlying_symbol: "BANKNIFTY", underlying_key: "NSE_INDEX|Nifty Bank", instrument_key: "NSE_FO|67070", lot_size: 30, trading_symbol: "BANKNIFTY FUT 23 FEB 27", strike_price: 0 },
    { weekly: true, segment: "NSE_FO", name: "NIFTY", exchange: "NSE", expiry: 1797964199000, instrument_type: "CE", underlying_symbol: "NIFTY", underlying_key: "NSE_INDEX|Nifty 50", instrument_key: "NSE_FO|59306", lot_size: 65, trading_symbol: "NIFTY 28700 CE 22 DEC 26", strike_price: 28700.0 },
  ]);
  const parsedMaster = parseInstrumentMaster(liveFormatSample);
  const futRow = parsedMaster.rows.find((r) => r.instrumentType === "FUT");
  t(
    "Instrument master parses the live JSON-array format with correct field names",
    parsedMaster.rows.length === 4 &&
      parsedMaster.parseMode === "json_array" &&
      parsedMaster.rows[0].instrumentKey === "NSE_INDEX|Nifty 50" &&
      parsedMaster.rows[0].tradingsymbol === "NIFTY" &&
      parsedMaster.rows[2].tradingsymbol === "BANKNIFTY FUT 23 FEB 27" &&
      parsedMaster.rows[2].underlyingKey === "NSE_INDEX|Nifty Bank",
    `${parsedMaster.rows.length} rows, mode ${parsedMaster.parseMode}, trading_symbol=${parsedMaster.rows[2]?.tradingsymbol}, underlying_key=${parsedMaster.rows[2]?.underlyingKey}`,
  );
  t(
    "Epoch-ms expiries convert to IST calendar dates for expiry resolution",
    expiryToDateString(1797964199000) !== null && /^\d{4}-\d{2}-\d{2}$/.test(expiryToDateString(1797964199000) as string),
    `expiry 1797964199000 -> ${expiryToDateString(1797964199000)}`,
  );
  t(
    "Futures resolution uses underlying_key (NIFTY cannot collide with BANKNIFTY)",
    futRow?.underlyingKey === "NSE_INDEX|Nifty Bank" && futRow?.underlyingSymbol === "BANKNIFTY",
    `FUT underlying_key=${futRow?.underlyingKey}, underlying_symbol=${futRow?.underlyingSymbol}`,
  );
  /* ---- Market Quote V3: documented response shape (fields + colon keying) ---- */
  const v3Sample = {
    ohlc: { open: 76.1, high: 77.25, low: 75.95, close: 76.59, volume: 24123697, ts: 1757000100000 },
    depth: {
      buy: [{ quantity: 6917, price: 76.55, orders: 20 }],
      sell: [{ quantity: 0, price: 0, orders: 0 }],
    },
    timestamp: "2026-09-04T15:22:31.099+05:30",
    instrument_token: "NSE_EQ|INE848E01016",
    symbol: "NHPC",
    last_price: 76.59,
    volume: 24123697,
    average_price: 76.42,
    oi: 0,
    net_change: 0.79,
    total_buy_quantity: 6917,
    total_sell_quantity: 0,
    last_trade_time: "1757000551130",
    prev_close_price: 75.8,
  };
  const v3 = parseV3Quote("NSE_EQ:NHPC", v3Sample);
  t(
    "Market Quote V3 shape parses LTP, OHLC, depth totals and both timestamp forms",
    v3 !== null &&
      v3.ltp === 76.59 &&
      v3.change === 0.79 &&
      v3.prevClose === 75.8 &&
      v3.open === 76.1 &&
      v3.totalBidQty === 6917 &&
      v3.bidLevels.length === 1 &&
      v3.instrumentKey === "NSE_EQ|INE848E01016" &&
      v3.networkTimestamp !== null &&
      v3.lastTradeTimestamp !== null,
    `ltp=${v3?.ltp}, net_change=${v3?.change}, prev_close=${v3?.prevClose}, bidLevels=${v3?.bidLevels.length}, ts=${v3?.networkTimestamp?.toISOString()}, ltt=${v3?.lastTradeTimestamp?.toISOString()}`,
  );

  /* ---- Market Quote V2 fallback shape ---- */
  const v2 = parseV2Quote("NSE_EQ|INE848E01016", {
    last_price: 101.5,
    volume: 5000,
    ohlc: { open: 100, high: 102, low: 99.5, close: 100.25 },
    depth: { buy: [{ quantity: 100, price: 101.4, orders: 2 }], sell: [{ quantity: 200, price: 101.6, orders: 3 }] },
  });
  t(
    "Market Quote V2 fallback shape parses depth and derives change from ohlc.close",
    v2 !== null && v2.ltp === 101.5 && v2.change !== null && Math.abs((v2.change as number) - 1.25) < 1e-9 && v2.totalAskQty === 200,
    `ltp=${v2?.ltp}, change=${v2?.change}, askQty=${v2?.totalAskQty}`,
  );

  /* ---- Upstox V3 Protobuf decoded message normalization ---- */
  const decodedFeed = normalizeFeedMessage({
    currentTs: { toNumber: () => 1_750_000_000_000 },
    feeds: {
      "NSE_FO|TEST": {
        fullFeed: {
          marketFF: {
            ltpc: { ltp: 213.75, cp: 205.25, ltt: "1750000000000" },
            marketLevel: { bidAskQuote: [{ bidQ: "75", bidP: 213.45, askQ: "525", askP: 213.9 }, { bidQ: "25", bidP: 213.4, askQ: "100", askP: 214.0 }] },
            optionGreeks: { delta: 0.4952, theta: -8.4, gamma: 0.0007, vega: 16.7 },
            marketOHLC: { ohlc: [{ interval: "1d", open: 210, high: 220, low: 208, close: 213.75, vol: "779625", ts: "1750000000000" }] },
            atp: 212.9, vtt: "779625", oi: 210000, iv: 0.131, tbq: 100, tsq: 625,
          },
        },
      },
    },
  });
  const normalizedFeed = decodedFeed[0];
  t("Upstox V3 FeedResponse fullFeed parses LTPC, OHLC, OI, volume and Greeks",Boolean(normalizedFeed && normalizedFeed.ltp===213.75 && normalizedFeed.oi===210000 && normalizedFeed.volume===779625 && normalizedFeed.open===210 && normalizedFeed.greeks?.delta===0.4952 && normalizedFeed.feedTimestamp===1_750_000_000_000),`ltp=${normalizedFeed?.ltp}; OI=${normalizedFeed?.oi}; volume=${normalizedFeed?.volume}; delta=${normalizedFeed?.greeks?.delta}`);
  t("Upstox V3 marketLevel.bidAskQuote normalizes both sides of depth",normalizedFeed?.bidLevels.length===2 && normalizedFeed.askLevels.length===2 && normalizedFeed.bidLevels[0].qty===75 && normalizedFeed.askLevels[0].qty===525,`bids=${normalizedFeed?.bidLevels.length}; asks=${normalizedFeed?.askLevels.length}`);
  const firstLevelFeed=normalizeFeedMessage({currentTs:"1750000000000",feeds:{"NSE_FO|OPTION":{firstLevelWithGreeks:{ltpc:{ltp:100,cp:95,ltt:"1750000000000"},firstDepth:{bidQ:"10",bidP:99.5,askQ:"20",askP:100.5},optionGreeks:{delta:0.51,gamma:0.001,theta:-4,vega:12},vtt:"500",oi:3000,iv:0.2}}}})[0];
  t("Upstox V3 firstLevelWithGreeks parses single-level depth and OI",Boolean(firstLevelFeed && firstLevelFeed.bidLevels[0]?.qty===10 && firstLevelFeed.askLevels[0]?.qty===20 && firstLevelFeed.oi===3000 && firstLevelFeed.greeks?.iv===0.2),`bid=${firstLevelFeed?.bidLevels[0]?.qty}; ask=${firstLevelFeed?.askLevels[0]?.qty}; OI=${firstLevelFeed?.oi}`);

  /* ---- Option Chain V2 envelope: unwrapped AND wrapped both must yield strikes ---- */
  const chainRow = {
    expiry_date: "2026-12-22",
    strike_price: 28700.0,
    call_options: {
      instrument_key: "NSE_FO|59306",
      market_data: { ltp: 210.5, bid_price: 209, ask_price: 212, bid_qty: 10, ask_qty: 12, volume: 5000, oi: 12345, prev_oi: 12000, close_price: 205 },
      option_greeks: { iv: 13.2, delta: 0.42, gamma: 0.0009, theta: -7.4, vega: 22.1, pop: 0.41 },
    },
    put_options: {
      instrument_key: "NSE_FO|59307",
      market_data: { ltp: 96.25, bid_price: 95, ask_price: 98, bid_qty: 8, ask_qty: 9, volume: 3000, oi: 15000, prev_oi: 15500, close_price: 99 },
      option_greeks: { iv: 13.9, delta: -0.58, gamma: 0.0009, theta: -7.1, vega: 22.1, pop: 0.59 },
    },
    put_call_option_analysis: { pcr: 1.215, pci: 0.55 },
  };
  const unwrapped = parseOptionChainEnvelope([chainRow], "2026-12-22");
  const wrapped = parseOptionChainEnvelope({ status: "success", data: [chainRow] }, "2026-12-22");
  t(
    "Option Chain V2 yields strikes whether the envelope is unwrapped or nested",
    unwrapped.rows.length === 1 && wrapped.rows.length === 1,
    `unwrapped=${unwrapped.rows.length} rows, wrapped=${wrapped.rows.length} rows`,
  );
  const chainRow1 = unwrapped.rows[0];
  t(
    "Option leg parses OI, prev OI, premiums and Greeks with derived spread",
    chainRow1.strike === 28700 &&
      chainRow1.call?.oi === 12345 &&
      chainRow1.call?.prevOi === 12000 &&
      chainRow1.call?.delta === 0.42 &&
      chainRow1.call?.iv === 13.2 &&
      chainRow1.put?.delta !== null &&
      chainRow1.call?.bidAskSpreadPct !== null,
    `CE OI ${chainRow1.call?.oi} (prev ${chainRow1.call?.prevOi}), delta ${chainRow1.call?.delta}, iv ${chainRow1.call?.iv}, spread% ${chainRow1.call?.bidAskSpreadPct}, PE delta ${chainRow1.put?.delta}`,
  );

  t(
    "Epoch-ms strings and ISO offsets both parse as source timestamps",
    parseUpstoxTimestamp("1757000551130") !== null && parseUpstoxTimestamp("2026-09-04T15:22:31.099+05:30") !== null,
    `epoch-ms -> ${parseUpstoxTimestamp("1757000551130")?.toISOString()}, ISO -> ${parseUpstoxTimestamp("2026-09-04T15:22:31.099+05:30")?.toISOString()}`,
  );

  const failed = checks.filter((c) => !c.passed);
  return Response.json(
    {
      ok: failed.length === 0,
      passed: checks.length - failed.length,
      total: checks.length,
      checks,
      note: "Deterministic fixtures are used only to verify module logic. They are never market data and never reach the UI or persistence layer.",
    },
    { status: failed.length === 0 ? 200 : 500 },
  );
}

function istDateStringFix(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
