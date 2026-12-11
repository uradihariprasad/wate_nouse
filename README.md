# DYNAMIC ENGINE

Independent private intraday market-intelligence terminal built with Next.js App Router, React/TypeScript, TradingView Lightweight Charts, PostgreSQL/Drizzle and Upstox market-data APIs.

## Core capabilities in this source

- Secure authenticated Upstox Analytics Token session.
- Upstox REST + Market Data Feed V3 integration, Protobuf decoding, rate-aware scheduling and SSE updates.
- Live spot/futures candles with forming-candle updates and 1m/2m/3m/5m/10m/15m chart intervals.
- Full active NSE F&O spot/futures quote scanner with preliminary momentum ranking and cross-sectional breadth proxy.
- Futures long buildup, short buildup, short covering and long unwinding candidates.
- CE/PE buying, writing, short-covering and long-unwinding candidates from synchronized premium/OI snapshots.
- 5m, 15m, session cumulative and total OI strike graphs.
- OI-ratio / OI-change / PCR / cross-check strike scoring.
- Buyer–Seller Control Oscillator with adaptive yellow line and seven scenario states.
- Timestamp-wise futures-to-spot mapped index Volume Profile with validation.
- Structural S/R, lifecycle, evidence audit and six-pillar scoring: PA 25 + reaction 10 + Buyer/Seller 25 + options 20 + futures 10 + Volume Profile 10.
- Market depth ladder, persistent authenticated watchlist, evidence-backed alerts and selected-instrument Trade Finder.
- Deterministic self-test endpoint: `/api/selftest`.

## Local setup

1. Copy `.env.example` to `.env.local`.
2. Configure `DATABASE_URL` and a stable random `ENGINE_SESSION_SECRET` (at least 32 bytes).
3. Run `npm install`.
4. Start PostgreSQL and run `npm run db:push`.
5. Run `npm run dev` and open `http://localhost:3000`.
6. Enter the Upstox Analytics Token through the authenticated app UI. Never put it in source code or chat.

## Render

Use `Dockerfile` and `render.yaml`. Configure the production secrets and persistent PostgreSQL service. Keep the terminal private and authenticated.

## Calculation and data-integrity notes

- Futures positioning is classified from price change + OI change; it is not proof of participant identity.
- CE/PE positioning is classified from premium change + OI change and qualified by underlying/Greeks/liquidity context; it does not prove actual writer/buyer identity.
- OI rolling windows require repeated timestamped observations. Unavailable windows remain unavailable.
- Futures-to-spot mapping uses each timestamp's own basis and rebuilds the mapped profile before calculating levels.
- OHLCV-based Volume Profile is estimated, not exact trade-level volume-at-price.
- Displayed bid/ask depth is resting liquidity, not executed order flow.
- True CVD/footprint requires reliable aggressor-side trade classification.
- Current Upstox-only data integration does not provide a verified news feed. A genuine news module needs an additional approved news provider.
- The full universe scanner currently ranks spot/futures evidence. Global multi-symbol CE/PE deep scanning and a global top-10 option-confirmed Trade Finder need a rate-budgeted chain-scan service.

See `ARCHITECTURE_AUDIT.md` and `docs/VERIFICATION_REPORT.md` for implementation scope and verification status. Do not treat the source as production-verified until dependencies install, build/tests pass, live Upstox validation succeeds and Render deployment is checked.
