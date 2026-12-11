# DYNAMIC ENGINE — Implementation & Verification Audit

Updated: 2026-12-11

## Project boundary

The uploaded ZIP is used only as an architecture/folder-layout reference. No feature module or trading calculation was merged from it. The current application is an independent implementation in this source tree.

## Implemented in source

### Market data and chart
- Upstox Analytics Token is entered through the authenticated server-side session flow and encrypted at rest.
- Upstox REST client, instrument master resolution, market-data V3 feed, Protobuf decoding, rate-aware scheduling, diagnostics and SSE engine stream are present.
- Historical and intraday candle acquisition, validation, de-duplication and live forming candle merge are implemented.
- Chart timeframe selector supports 1m, 2m, 3m, 5m, 10m and 15m using session-anchored aggregation from 1m candles.
- Live forming candles update the selected bucket and are not used as completed structural candles.

### Futures and options
- Futures price/OI classification: long buildup, short buildup, short covering and long unwinding candidates.
- Timestamped OI metrics include 5m, 15m and session cumulative changes; session observations are filtered by IST trading date and the in-memory buffer is sized for a full session.
- CE/PE premium/OI matrix: buying, writing, short-covering and long-unwinding candidates.
- Options classification includes timestamped premium and OI comparisons, IV/Greeks/volume/liquidity coverage and explicit caveats that aggregate OI cannot identify participant identity.
- Four strike graphs are implemented: 5m OI change, 15m OI change, session cumulative OI change and current total OI.
- Strike scoring components are explicitly 30 OI-ratio points + 35 OI-change points + 15 PCR points + 20 underlying cross-check points.

### Buyer–Seller Control
- Buyer and seller evidence scores, adaptive yellow control line, seven scenario labels, early-warning/takeover/retest event labels and history panel are present.
- Missing evidence is excluded and observed weights are normalized; no true CVD/footprint claim is made without aggressor-side trade classification.
- Displayed depth is labelled as resting liquidity, not executed buyer/seller volume.

### Futures-to-spot Volume Profile
- Index profile mapping uses synchronized futures and spot candles.
- Each futures candle is mapped using its own timestamp-specific basis: `Basis(t) = FuturesClose(t) - SpotClose(t)`.
- Mapped OHLC is rebuilt on the spot scale before POC/VAH/VAL/HVN/LVN are recalculated.
- Timestamp skew, matched count, coverage, contract expiry and quality state are exposed.
- Mapping is withheld when synchronized data is insufficient; OHLCV-derived volume-at-price is explicitly estimated.

### Structural S/R and scoring
- Structural price-action candidate generation, swing/zone logic, clustering, level selection, reaction, break/sweep and lifecycle state logic are present.
- OI-derived option evidence remains separate from structural price-action levels.
- S/R score weights now total exactly 100: structural PA 25 + completed-candle reaction 10 + Buyer/Seller control 25 + Options 20 + Futures 10 + Volume Profile 10.
- Missing evidence contributes no points and reduces weighted coverage.
- Score is evidence strength, not rejection probability.
- UI exposes all six pillars and their evidence audit trail.
- Initial strength bands: 90–100 very strong; 80–89 strong; 60–79 moderate; 50–59 fragile; 30–49 weak; 0–29 very weak/faded.

### Scanner, watchlist, depth and sentiment
- Full active NSE F&O universe is resolved from the Upstox instrument master; the scanner batches live spot/futures quotes and computes futures positioning and preliminary bullish/bearish momentum scores.
- Scanner exposes a cross-sectional breadth/sentiment proxy and coverage. It is not participant-level institutional flow.
- Per-session authenticated persistent watchlist API and UI are implemented.
- Market-depth bid/ask ladder and normalized displayed-depth imbalance are exposed where quotes include depth.
- Existing alert generation/persistence and alert panel are present.
- Selected-instrument Trade Finder candidate is gated on synchronized futures, Buyer/Seller, matching option positioning and a structural invalidation level. It does not fabricate a trade when evidence is missing.

## Explicit data/provider limitations (not defects to hide)

- Upstox market-data feed does not provide reliable aggressor-side executed buy/sell classification in the current integration. True CVD/footprint and actual executed buyer/seller attribution cannot be claimed.
- Aggregate OI and premium changes cannot prove actual institutional participant identity or intent; classifications are positioning candidates.
- Candle OHLCV does not provide exact traded volume-at-price; Volume Profile is an estimate.
- The current Upstox-only integration has no verified news endpoint/feed. A genuine last-24-hour news module requires an additional approved news source. No fabricated news is shown.
- Index constituent membership/weights are not supplied by the integrated Upstox endpoints; constituent-contribution alignment remains unavailable rather than using an invented fixed basket.
- Full-universe scan ranks spot/futures momentum for all resolved underlyings. CE/PE chain intelligence is calculated for the actively selected instrument; a rate-budgeted multi-underlying option-chain deep-scan queue and a global top-10 option-confirmed Trade Finder are not yet verified as complete.

## Verification performed in this environment

- TypeScript/TSX syntax transpilation: 49 source files, no syntax diagnostics.
- Deterministic calculation checks executed for 8 CE/PE positioning combinations, 4 futures positioning combinations, depth imbalance and a qualified Trade Finder candidate.
- The `/api/selftest` route includes expanded checks for the CE/PE matrix, futures matrix, strike score breakdown, score-weight total, mapping and timeframe aggregation.
- Full dependency-aware TypeScript check and production build were not completed because `npm install` timed out while reaching the package registry. The resulting `tsc` output is therefore dominated by missing installed dependency/type packages and cannot be treated as a successful full typecheck.
- No user's live Upstox Analytics Token was available; live option-chain cadence, live feed stability and real-session mapped-profile quality were not verified.
- Render deployment was not performed or verified.

## Release gate

This source archive is a substantially expanded implementation, but it must not be labelled fully production-verified until dependencies install, the full typecheck/lint/build pass, the authenticated Upstox live-data acceptance tests pass, and Render health/deployment are verified. The missing news-source decision and global option-chain deep-scan remain explicit release items.
