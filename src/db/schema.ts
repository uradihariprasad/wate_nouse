import {
  pgTable,
  serial,
  text,
  timestamp,
  doublePrecision,
  integer,
  jsonb,
  boolean,
  index,
  uniqueIndex,
} from "drizzle-orm/pg-core";

/**
 * DYNAMIC ENGINE persistence layer.
 * Only real data obtained from Upstox is persisted. Nothing here ever holds
 * synthetic market values.
 */

/** Upstox access tokens live server-side only, encrypted at rest. */
export const engineSessions = pgTable("engine_sessions", {
  id: text("id").primaryKey(),
  tokenCipher: text("token_cipher").notNull(),
  tokenIv: text("token_iv").notNull(),
  tokenTag: text("token_tag").notNull(),
  profile: jsonb("profile").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastValidatedAt: timestamp("last_validated_at", { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

/** Resolved instrument master rows (spot / futures / option contracts actually listed). */
export const instruments = pgTable(
  "instruments",
  {
    instrumentKey: text("instrument_key").primaryKey(),
    tradingsymbol: text("tradingsymbol").notNull(),
    name: text("name"),
    exchange: text("exchange").notNull(),
    segment: text("segment").notNull(),
    instrumentType: text("instrument_type").notNull(),
    underlying: text("underlying"),
    expiry: text("expiry"),
    strike: doublePrecision("strike"),
    lotSize: integer("lot_size"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("instruments_underlying_idx").on(t.underlying)],
);

/** Timestamped option-chain snapshots — the only basis for OI / OI-velocity math. */
export const oiSnapshots = pgTable(
  "oi_snapshots",
  {
    id: serial("id").primaryKey(),
    symbol: text("symbol").notNull(),
    expiry: text("expiry").notNull(),
    strike: doublePrecision("strike").notNull(),
    optionType: text("option_type").notNull(),
    ltp: doublePrecision("ltp"),
    prevClose: doublePrecision("prev_close"),
    iv: doublePrecision("iv"),
    delta: doublePrecision("delta"),
    gamma: doublePrecision("gamma"),
    theta: doublePrecision("theta"),
    vega: doublePrecision("vega"),
    oi: doublePrecision("oi"),
    prevOi: doublePrecision("prev_oi"),
    volume: doublePrecision("volume"),
    bidPrice: doublePrecision("bid_price"),
    askPrice: doublePrecision("ask_price"),
    bidQty: doublePrecision("bid_qty"),
    askQty: doublePrecision("ask_qty"),
    sourceTimestamp: timestamp("source_timestamp", { withTimezone: true }),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("oi_snapshots_symbol_time_idx").on(t.symbol, t.capturedAt),
    index("oi_snapshots_chain_idx").on(t.symbol, t.expiry, t.strike, t.optionType, t.capturedAt),
  ],
);

/** Synchronized spot/futures observations used for basis mapping. */
export const basisSnapshots = pgTable(
  "basis_snapshots",
  {
    id: serial("id").primaryKey(),
    symbol: text("symbol").notNull(),
    futuresKey: text("futures_key").notNull(),
    spotLtp: doublePrecision("spot_ltp"),
    futuresLtp: doublePrecision("futures_ltp"),
    basis: doublePrecision("basis"),
    spotTimestamp: timestamp("spot_timestamp", { withTimezone: true }),
    futuresTimestamp: timestamp("futures_timestamp", { withTimezone: true }),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("basis_snapshots_symbol_idx").on(t.symbol, t.capturedAt)],
);

/** Authoritative per-instrument engine output (one row per evaluation). */
export const engineSnapshots = pgTable(
  "engine_snapshots",
  {
    id: serial("id").primaryKey(),
    symbol: text("symbol").notNull(),
    dataMode: text("data_mode").notNull(),
    tradingSession: text("trading_session").notNull(),
    coverage: doublePrecision("coverage"),
    output: jsonb("output").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("engine_snapshots_symbol_idx").on(t.symbol, t.createdAt)],
);

/** Structural level state — broken levels are never deleted. */
export const levelStates = pgTable(
  "level_states",
  {
    id: serial("id").primaryKey(),
    symbol: text("symbol").notNull(),
    levelKey: text("level_key").notNull(),
    tradingSession: text("trading_session").notNull(),
    kind: text("kind").notNull(),
    originType: text("origin_type").notNull(),
    timeframe: text("timeframe").notNull(),
    anchor: doublePrecision("anchor").notNull(),
    zoneHigh: doublePrecision("zone_high").notNull(),
    zoneLow: doublePrecision("zone_low").notNull(),
    lifecycle: text("lifecycle").notNull(),
    trend: text("trend").notNull(),
    score: doublePrecision("score"),
    coverage: doublePrecision("coverage"),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull(),
    lastUpdatedAt: timestamp("last_updated_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex("level_states_unique_idx").on(t.symbol, t.levelKey, t.tradingSession),
    index("level_states_symbol_idx").on(t.symbol, t.tradingSession),
  ],
);

/** Lifecycle / score transitions, retained for auditability. */
export const levelEvents = pgTable(
  "level_events",
  {
    id: serial("id").primaryKey(),
    symbol: text("symbol").notNull(),
    levelKey: text("level_key").notNull(),
    tradingSession: text("trading_session").notNull(),
    eventType: text("event_type").notNull(),
    score: doublePrecision("score"),
    payload: jsonb("payload"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("level_events_symbol_idx").on(t.symbol, t.levelKey, t.at)],
);

/** Evidence-backed alerts. */
export const alerts = pgTable(
  "alerts",
  {
    id: serial("id").primaryKey(),
    symbol: text("symbol").notNull(),
    tradingSession: text("trading_session").notNull(),
    severity: text("severity").notNull(),
    category: text("category").notNull(),
    title: text("title").notNull(),
    message: text("message").notNull(),
    evidence: jsonb("evidence"),
    dedupeKey: text("dedupe_key").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("alerts_dedupe_idx").on(t.symbol, t.dedupeKey, t.tradingSession),
    index("alerts_symbol_idx").on(t.symbol, t.at),
  ],
);

/** Historical validation runs (Module 17) — real candles only. */
export const backtestRuns = pgTable("backtest_runs", {
  id: serial("id").primaryKey(),
  symbol: text("symbol").notNull(),
  interval: text("interval").notNull(),
  fromDate: text("from_date").notNull(),
  toDate: text("to_date").notNull(),
  parameters: jsonb("parameters").notNull(),
  results: jsonb("results").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Feed / REST health audit trail. */
export const apiEvents = pgTable(
  "api_events",
  {
    id: serial("id").primaryKey(),
    kind: text("kind").notNull(),
    status: text("status").notNull(),
    detail: text("detail").notNull(),
    statusCode: integer("status_code"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("api_events_at_idx").on(t.at)],
);

export const flags = pgTable("flags", {
  key: text("key").primaryKey(),
  value: boolean("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});


/** Per-Upstox-session watchlist; symbols are validated against the live instrument master at API boundaries. */
export const watchlistItems = pgTable("watchlist_items", {
  id: serial("id").primaryKey(),
  sessionId: text("session_id").notNull(),
  symbol: text("symbol").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [uniqueIndex("watchlist_session_symbol_idx").on(t.sessionId,t.symbol),index("watchlist_session_idx").on(t.sessionId)]);
