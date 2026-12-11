# Live Integration and Mobile Readiness Audit

Date: 2026-12-11

## Upstox V3 corrections applied in this revision

1. Market Data Feed V3 now requests a fresh one-time authorized WebSocket redirect URI from `/v3/feed/market-data-feed/authorize` before opening the socket. The one-time URI is never logged.
2. WebSocket subscription control messages are JSON encoded into binary frames, as required by the V3 documentation.
3. Subscription requests are grouped by mode (`ltpc` and `full`) so a mixed subscription does not incorrectly promote every key to `full`.
4. The feed parser resolves the official `FeedResponse` Protobuf message, not a guessed `MarketDataFeed` message name.
5. The feed normalizer reads the documented V3 message structures: `feeds[key].ltpc`, `fullFeed.marketFF`, `fullFeed.indexFF`, `marketLevel.bidAskQuote`, `marketOHLC.ohlc`, and `firstLevelWithGreeks`.
6. Protobuf 64-bit integer values are normalized through `toNumber()` when the decoder returns Long objects.
7. `market_info` control messages are not counted as rejected price updates.
8. Subscription changes send incremental `sub` and `unsub` messages; the previous subscription snapshot is compared before it is replaced.
9. Feed subscription ceilings are checked before connecting. Exceeding the V3 combined/full limits is reported as a feed error rather than silently truncating the requested symbols.
10. Heartbeat/ping/pong timestamps are tracked. The feed does not interpret a quiet market by itself as a failed data connection.
11. Logout stops the scheduler and feed, clears in-memory market state, and only then revokes the stored session. An in-flight feed authorization is prevented from opening a socket after logout.
12. The REST rate scheduler now waits for the actual limiting time window. A full 60-second window no longer causes repeated short waits based only on the one-second window.
13. Historical candle resampling is anchored to 09:15 IST, deduplicates timestamps, and carries the latest OI observation within each bucket.

## Mobile readiness changes

- Added device-width viewport metadata and `viewport-fit=cover`.
- Added safe-area bottom padding.
- Prevented horizontal page overflow.
- Added `min-w-0` and bounded width to the main terminal/chart containers.
- Reduced chart height on narrow screens.
- Enabled horizontal touch drag and pinch scaling on the chart while allowing vertical page scroll gestures.
- Kept table panels in horizontally scrollable containers rather than forcing the entire page wider than the viewport.

## Verification performed in this environment

- TypeScript/TSX syntax transpilation: 49 files, zero syntax diagnostics.
- Standalone chart timeframe checks: 1m, 2m, 3m, 5m, 10m and 15m buckets aligned from 09:15 IST; forming candle merge fixture passed.
- Upstox V3 `fullFeed` and `firstLevelWithGreeks` normalization fixtures executed independently; LTPC/OHLC/OI/volume/Greeks/depth and Long timestamp conversion passed.
- Backend IST resampling fixture passed for 5-minute bucket OHLCV/OI aggregation.
- Static source review of Upstox V3 authorize, Protobuf shape, binary subscription, mode limits and feed lifecycle.

## Not verified here

- Dependency-aware TypeScript typecheck, ESLint and Next.js production build: dependencies could not be installed because the npm registry request timed out in this environment.
- Live Upstox token and actual WebSocket connection: requires the user's own Analytics Token and network access from the deployed/runtime environment.
- Real-market Protobuf decoding against a live feed.
- Real phone/tablet browser interaction: no runnable Next.js build or Playwright/Puppeteer browser harness was available. Responsive code was audited and adjusted, but this is not represented as device QA.
- PostgreSQL integration and Render deployment: the user will perform deployment; deployment is not claimed as complete.

## Live validation procedure after the user deploys

1. Add the Upstox Analytics Token only in the app's secure token field.
2. Confirm `/api/auth` reports successful market-data token validation.
3. Confirm diagnostics show instrument master loaded and a WebSocket `connected` state.
4. Confirm `decodeCount` increases after the initial market-info message and market snapshot.
5. Confirm spot/futures quote timestamps advance during market hours.
6. Confirm chart candles update in place and the selected timeframe changes bucket aggregation without duplicate candles.
7. Confirm the full-universe scan reports universe count, live count, unavailable count and failed batches.
8. Test logout and confirm the feed is closed, scheduler stopped and in-memory instrument count is zero.
9. Test on an actual mobile browser: vertical page scroll, horizontal chart pan, pinch zoom, price-axis zoom, symbol selection, timeframe buttons, table horizontal scroll, login and logout.
