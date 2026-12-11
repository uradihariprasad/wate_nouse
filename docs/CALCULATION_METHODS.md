# DYNAMIC ENGINE — Calculation Methodology

All timestamps are UTC internally and exchange-session calculations use `Asia/Kolkata`. Every rolling calculation requires timestamped observations. Missing observations are `null`/unavailable, never silently replaced with zero.

## 1. Futures positioning

For current futures price `F_t`, reference price `F_b`, current OI `OI_t` and reference OI `OI_b`:

- `PriceChangePct = (F_t - F_b) / F_b × 100`
- `OIChange = OI_t - OI_b`
- `OIChangePct = OIChange / OI_b × 100`, only when `OI_b > 0`

Classification:

| Price change | OI change | Candidate interpretation |
|---|---|---|
| Positive | Positive | Long buildup |
| Negative | Positive | Short buildup |
| Positive | Negative | Short covering |
| Negative | Negative | Long unwinding |
| Otherwise | Otherwise | Neutral / insufficient |

A classification is a positioning interpretation, not proof of who opened the contract.

## 2. Options CE/PE positioning

For each strike and option side, compare current premium and OI with the latest valid observation at least the selected rolling window old.

- `PremiumChange = Premium_t - Premium_b`
- `PremiumChangePct = PremiumChange / Premium_b × 100`, only when baseline premium is non-zero.
- `OIChange = OI_t - OI_b`
- `OIChangePct = OIChange / OI_b × 100`, only when baseline OI is positive.

| Contract | Premium | OI | Candidate interpretation |
|---|---|---|---|
| CE | Up | Up | Call buying |
| CE | Down | Up | Call writing |
| CE | Up | Down | Call short covering |
| CE | Down | Down | Call long unwinding |
| PE | Up | Up | Put buying |
| PE | Down | Up | Put writing |
| PE | Up | Down | Put short covering |
| PE | Down | Down | Put long unwinding |

Interpretation is qualified by underlying price, volume, IV, Delta, Gamma, Theta, Vega, bid/ask spread and data freshness. It does not identify participant intent.

## 3. Strike score

For a strike with CE OI and PE OI:

- `TotalOI = CEOI + PEOI`
- CE OI share = `CEOI / TotalOI`
- PE OI share = `PEOI / TotalOI`
- `PCR = PEOI / CEOI`, only when `CEOI > 0`

Score components (maximum 100):

1. OI ratio/share: up to 30 points.
2. Absolute rolling OI change magnitude: up to 35 points, normalized against a 10% OI-change reference.
3. PCR context: up to 15 points; bullish context uses PCR, bearish context uses inverse PCR, capped at the configured 1.5 reference.
4. Underlying cross-check: 20 points when direction agrees, 0 when it conflicts, 10 when direction is neutral/unknown.

The component breakdown is exposed. A score is not a probability.

## 4. Buyer–Seller Control

Buyer and seller component values are normalized to 0–100. Current components:

- Futures price/OI evidence: 30 weight.
- Options premium/OI evidence: 25 weight.
- Spot/futures momentum: 15 weight.
- Displayed bid/ask depth: 10 weight.
- Executed aggressor-side flow: reserved 20 weight and included only if a reliable provider feed is available.

Available weights are re-normalized. Coverage is the available weight divided by the configured total observable weight. Depth is resting liquidity, not executed flow.

The adaptive yellow control line is regime-aware. In a buyer regime it begins below buyer strength and rises as buyer strength deteriorates; in a seller regime it begins above seller strength and falls as seller strength deteriorates. Yellow-line crosses are early warnings. Green/red crossovers are separate takeover candidates. Price confirmation is required before calling a reversal confirmed.

Seven states: buyer domination, buyer weakening, buyer retest/defence, seller domination, seller weakening, seller retest/defence, consolidation.

## 5. Futures-to-spot mapping

For synchronized timestamp `t`:

- `Basis_t = FuturesClose_t - SpotClose_t`
- For every futures price bin `p_f,t`, `SpotEquivalent_t = p_f,t - Basis_t`

Map each timestamp's OHLC/volume-bin contribution first, then aggregate all mapped contributions and recalculate POC, VAH, VAL, HVN and LVN. Never shift an already-calculated futures POC/VAH/VAL by one fixed basis.

Current validation uses maximum 60-second candle timestamp skew, at least 10 matched observations, at least 50% match coverage for degraded availability and stricter thresholds for high quality. Contract rollover is isolated. No synchronized spot reference means no mapped profile.

## 6. Volume Profile

Current source uses candle OHLCV. Each candle's total volume is spread evenly over price bins intersecting its high-low range. This is estimated volume-at-price, not exchange trade-level VAP.

- POC = bin with maximum allocated volume.
- Value Area = expand from POC toward the larger adjacent bin until at least 70% of allocated session volume is included.
- VAH/VAL = outer boundaries of that selected range.
- HVN/LVN = local distribution nodes based on normalized volume quantiles.

## 7. Structural S/R score

Maximum 100 points:

- Structural price action: 25.
- Completed-candle reaction: 10.
- Buyer/Seller control aligned to the level: 25.
- Options intelligence: 20.
- Futures positioning aligned to the level: 10.
- Volume Profile confluence: 10.

Support uses buyer-side and bullish futures evidence; resistance uses seller-side and bearish futures evidence. Unavailable evidence earns no points and reduces weighted coverage. An OI-only strike is not a structural level until price confirms it.

Strength bands: 90–100 very strong; 80–89 strong; 60–79 moderate; 50–59 fragile; 30–49 weak; 0–29 very weak/faded. These bands describe evidence strength, not rejection probability.

## 8. Full-universe scanner

The scanner resolves the current active F&O universe from the instrument master, then batches spot and nearest-futures quote requests. Preliminary momentum ranking combines normalized spot price movement with futures price/OI classification. It reports universe coverage and unavailable instruments. It does not imply that every option chain has been scanned.

## 9. Trade candidate gate

A selected-instrument candidate requires a valid price, ATR, structural invalidation, futures positioning, Buyer/Seller scores, and a matching CE/PE positioning candidate. It is withheld when required evidence is missing. Target references are ATR-based and risk/reward is computed against the structural invalidation price. This is research output, not a trade guarantee or order instruction.
