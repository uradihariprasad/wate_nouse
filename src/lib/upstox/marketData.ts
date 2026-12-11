import { ENGINE_CONFIG } from "@/lib/config";
import { istDateString, parseUpstoxTimestamp } from "@/lib/time";
import { upstoxRequest, UpstoxError } from "@/lib/upstox/client";

export type RawCandle = {
  timestamp: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  openInterest: number | null;
};

export type Candle = {
  time: number; // epoch ms (IST absolute)
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  openInterest: number | null;
};

export type QuoteSnapshot = {
  instrumentKey: string;
  ltp: number | null;
  change: number | null;
  open: number | null;
  high: number | null;
  low: number | null;
  prevClose: number | null;
  volume: number | null;
  oi: number | null;
  avgPrice: number | null;
  lastQty: number | null;
  bidLevels: Array<{ price: number; qty: number; orders: number }>;
  askLevels: Array<{ price: number; qty: number; orders: number }>;
  totalBidQty: number | null;
  totalAskQty: number | null;
  lastTradeTimestamp: Date | null;
  networkTimestamp: Date | null;
  source: string;
  raw: Record<string, unknown>;
};

export type OptionChainRow = {
  strike: number;
  expiry: string;
  call: OptionLeg | null;
  put: OptionLeg | null;
  pcr: number | null;
  pci: number | null;
};

export type OptionLeg = {
  instrumentKey: string | null;
  tradingsymbol: string | null;
  ltp: number | null;
  prevClose: number | null;
  bidPrice: number | null;
  askPrice: number | null;
  bidQty: number | null;
  askQty: number | null;
  volume: number | null;
  oi: number | null;
  prevOi: number | null;
  iv: number | null;
  delta: number | null;
  gamma: number | null;
  theta: number | null;
  vega: number | null;
  pop: number | null;
  bidAskSpreadPct: number | null;
};

export type OptionChainSnapshot = {
  underlyingKey: string;
  expiry: string;
  rows: OptionChainRow[];
  capturedAt: Date;
  sourceTimestamp: Date | null;
  atmStrike: number | null;
};

const num = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = typeof v === "string" ? Number(v) : (v as number);
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

function readTimestamp(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number") return parseUpstoxTimestamp(value);
  return null;
}

function parseCandleRow(row: unknown[]): RawCandle | null {
  if (!Array.isArray(row) || row.length < 5) return null;
  const open = num(row[1]);
  const high = num(row[2]);
  const low = num(row[3]);
  const close = num(row[4]);
  const ts = typeof row[0] === "string" ? row[0] : null;
  if (!ts || open === null || high === null || low === null || close === null) return null;
  return {
    timestamp: ts,
    open,
    high,
    low,
    close,
    volume: num(row[5]) ?? 0,
    openInterest: num(row[6]),
  };
}

type CandleResponse = { candles?: unknown[][] };

function encodeKey(key: string): string {
  return encodeURIComponent(key);
}

/** Upstox Historical Candle V3 — supports arbitrary unit/interval pairs. */
export async function fetchHistoricalCandles(
  instrumentKey: string,
  args: { unit: "minutes" | "hours" | "days" | "weeks" | "months"; interval: number; from: string; to: string },
  token: string,
): Promise<RawCandle[]> {
  const path = `/v3/historical-candle/${encodeKey(instrumentKey)}/${args.unit}/${args.interval}/${args.to}/${args.from}`;
  const data = await upstoxRequest<CandleResponse>({
    path,
    token,
    key: `hist:${instrumentKey}:${args.unit}:${args.interval}:${args.from}:${args.to}`,
    retries: 2,
  });
  const rows = data?.candles ?? [];
  return rows.map(parseCandleRow).filter((c): c is RawCandle => c !== null);
}

/** Upstox Intraday Candle V3 — current-session candles only. */
export async function fetchIntradayCandles(
  instrumentKey: string,
  interval: "1minute" | "30minute" | "day",
  token: string,
): Promise<RawCandle[]> {
  const path = `/v3/historical-candle/intraday/${encodeKey(instrumentKey)}/${interval}`;
  const data = await upstoxRequest<CandleResponse>({
    path,
    token,
    key: `intraday:${instrumentKey}:${interval}`,
    retries: 2,
  });
  const rows = data?.candles ?? [];
  return rows.map(parseCandleRow).filter((c): c is RawCandle => c !== null);
}

/** Raw candle list → normalised candles with absolute epoch-ms timestamps. */
export function toCandles(raw: RawCandle[]): Candle[] {
  return raw
    .map((c) => {
      const t = parseUpstoxTimestamp(c.timestamp);
      return t ? { time: t.getTime(), open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume, openInterest: c.openInterest } : null;
    })
    .filter((c): c is Candle => c !== null)
    .sort((a, b) => a.time - b.time);
}

export type TimeframeBundle = {
  m1: Candle[];
  m5: Candle[];
  m15: Candle[];
  daily: Candle[];
  fetchedAt: Date;
  warnings: string[];
  sources: string[];
};

function overlapDays(interval: "1m" | "5m" | "15m" | "1d", intraday: Candle[], historical: Candle[]): Candle[] {
  const map = new Map<number, Candle>();
  for (const c of [...historical, ...intraday]) {
    map.set(c.time, c);
  }
  void interval;
  return Array.from(map.values()).sort((a, b) => a.time - b.time);
}

/**
 * Multi-timeframe candle collection. Uses V3 custom intervals directly, merges
 * intraday + historical, and records every limitation encountered.
 */
export async function fetchTimeframeBundle(
  instrumentKey: string,
  token: string,
  historyDays = ENGINE_CONFIG.scheduler.historyDays,
): Promise<TimeframeBundle> {
  const today = istDateString(new Date());
  const fromDate = new Date(Date.now() - historyDays * 86_400_000);
  const warnings: string[] = [];
  const sources: string[] = [];

  const [h1, h5, h15, hd, i1] = await Promise.all([
    fetchHistoricalCandles(instrumentKey, { unit: "minutes", interval: 1, from: istDateString(fromDate), to: today }, token).catch(
      (e) => {
        warnings.push(`1-minute historical unavailable: ${describe(e)}`);
        return [] as RawCandle[];
      },
    ),
    fetchHistoricalCandles(instrumentKey, { unit: "minutes", interval: 5, from: istDateString(fromDate), to: today }, token).catch(
      (e) => {
        warnings.push(`5-minute historical unavailable: ${describe(e)}`);
        return [] as RawCandle[];
      },
    ),
    fetchHistoricalCandles(instrumentKey, { unit: "minutes", interval: 15, from: istDateString(fromDate), to: today }, token).catch(
      (e) => {
        warnings.push(`15-minute historical unavailable: ${describe(e)}`);
        return [] as RawCandle[];
      },
    ),
    fetchHistoricalCandles(instrumentKey, { unit: "days", interval: 1, from: istDateString(new Date(Date.now() - 400 * 86_400_000)), to: today }, token).catch(
      (e) => {
        warnings.push(`daily historical unavailable: ${describe(e)}`);
        return [] as RawCandle[];
      },
    ),
    fetchIntradayCandles(instrumentKey, "1minute", token).catch((e) => {
      warnings.push(`1-minute intraday unavailable: ${describe(e)}`);
      return [] as RawCandle[];
    }),
  ]);

  sources.push("historical-candle/v3", "historical-candle/intraday/v3");
  if (h1.length === 0 && i1.length === 0) warnings.push("No 1-minute candles available from Upstox");
  if (hd.length === 0) warnings.push("No daily candles available from Upstox");

  return {
    m1: overlapDays("1m", toCandles(i1), toCandles(h1)),
    m5: overlapDays("5m", toCandles(resample(toCandles([...h1, ...i1]), 5)), toCandles(h5)),
    m15: overlapDays("15m", toCandles(resample(toCandles([...h1, ...i1]), 15)), toCandles(h15)),
    daily: toCandles(hd),
    fetchedAt: new Date(),
    warnings,
    sources,
  };
}

export function describe(err: unknown): string {
  if (err instanceof UpstoxError) return `${err.kind}: ${err.detail}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Aggregate validated 1-minute candles into N-minute buckets (IST-aligned). */
export function resample(candles: Candle[], minutes: number): RawCandle[] {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw new Error(`Unsupported candle aggregation interval: ${minutes}`);
  const out: RawCandle[] = [];
  const bucketMs = minutes * 60_000;
  const istOffset = 330 * 60_000;
  const sessionStartMs = 9 * 60 * 60_000 + 15 * 60_000;
  const sorted = [...candles].sort((a, b) => a.time - b.time);
  let current: { start: number; o: number; h: number; l: number; c: number; v: number; oi: number | null } | null = null;
  let lastTimestamp = -Infinity;
  for (const candle of sorted) {
    if (!Number.isFinite(candle.time) || candle.time <= lastTimestamp) continue;
    lastTimestamp = candle.time;
    const istTime = candle.time + istOffset;
    const istDayStart = Math.floor(istTime / 86_400_000) * 86_400_000;
    const sessionStart = istDayStart + sessionStartMs;
    const bucketStart = sessionStart + Math.floor((istTime - sessionStart) / bucketMs) * bucketMs - istOffset;
    if (!current || current.start !== bucketStart) {
      if (current) out.push({ timestamp: new Date(current.start).toISOString(), open: current.o, high: current.h, low: current.l, close: current.c, volume: current.v, openInterest: current.oi });
      current = { start: bucketStart, o: candle.open, h: candle.high, l: candle.low, c: candle.close, v: candle.volume, oi: candle.openInterest };
    } else {
      current.h = Math.max(current.h, candle.high);
      current.l = Math.min(current.l, candle.low);
      current.c = candle.close;
      current.v += candle.volume;
      current.oi = candle.openInterest;
    }
  }
  if (current) out.push({ timestamp: new Date(current.start).toISOString(), open: current.o, high: current.h, low: current.l, close: current.c, volume: current.v, openInterest: current.oi });
  return out;
}

function normalizeLevels(list: unknown): Array<{ price: number; qty: number; orders: number }> {
  if (!Array.isArray(list)) return [];
  return list
    .map((lvl) => {
      const o = lvl as Record<string, unknown>;
      return { price: num(o.price) ?? 0, qty: num(o.quantity) ?? 0, orders: num(o.orders) ?? 0 };
    })
    .filter((l) => l.price > 0);
}

/**
 * Upstox Full Market Quotes — V3 is the documented current version and is tried
 * first; V2 is used only as a documented fallback. Both response shapes are
 * normalised, and results are indexed by the pipe instrument key AND by the
 * colon key that V3 returns, so lookups always resolve.
 */
export async function fetchQuotes(instrumentKeys: string[], token: string): Promise<Record<string, QuoteSnapshot>> {
  if (instrumentKeys.length === 0) return {};
  const errors: string[] = [];
  try {
    const v3 = await upstoxRequest<Record<string, Record<string, unknown>>>({
      path: "/v3/market-quote/quotes",
      query: { instrument_key: instrumentKeys.join(",") },
      token,
      key: `quotesv3:${instrumentKeys.join(",")}`,
      retries: 1,
      timeoutMs: 12_000,
    });
    return indexQuotes(v3, keys => keys, parseV3Quote, "market-quote/v3");
  } catch (err) {
    if (err instanceof UpstoxError && err.statusCode === 429) throw err;
    errors.push(`v3: ${describe(err)}`);
  }
  try {
    const v2 = await upstoxRequest<Record<string, Record<string, unknown>>>({
      path: "/v2/market-quote/quotes",
      query: { instrument_key: instrumentKeys.join(",") },
      token,
      key: `quotesv2:${instrumentKeys.join(",")}`,
      retries: 1,
      timeoutMs: 12_000,
    });
    return indexQuotes(v2, keys => keys, parseV2Quote, "market-quote/v2");
  } catch (err) {
    if (err instanceof UpstoxError && err.statusCode === 429) throw err;
    errors.push(`v2: ${describe(err)}`);
  }
  throw new UpstoxError({
    kind: "client",
    message: `Upstox market quote unavailable on V3 and V2: ${errors.join(" | ")}`,
    endpoint: "/v3/market-quote/quotes",
    detail: errors.join(" | "),
  });
}

/** Indexes a raw quote map by pipe instrument key and by colon key. */
function indexQuotes(
  raw: Record<string, Record<string, unknown>>,
  keyOf: (keys: string[]) => string[],
  parse: (key: string, q: Record<string, unknown>) => QuoteSnapshot | null,
  source: string,
): Record<string, QuoteSnapshot> {
  const out: Record<string, QuoteSnapshot> = {};
  for (const [key, q] of Object.entries(raw ?? {})) {
    const snapshot = parse(key, q ?? {});
    if (!snapshot) continue;
    snapshot.source = source;
    const pipeKey = snapshot.instrumentKey;
    if (pipeKey) out[pipeKey] = snapshot;
    out[key] = snapshot;
  }
  return out;
}

function levelsFrom(list: unknown): Array<{ price: number; qty: number; orders: number }> {
  if (!Array.isArray(list)) return [];
  return list
    .map((lvl) => {
      const o = lvl as Record<string, unknown>;
      return { price: num(o.price) ?? 0, qty: num(o.quantity) ?? num(o.qty) ?? 0, orders: num(o.orders) ?? 0 };
    })
    .filter((l) => l.price > 0);
}

function totalsOf(list: Array<{ price: number; qty: number; orders: number }>): number | null {
  return list.length ? list.reduce((s, l) => s + l.qty, 0) : null;
}

/** V3 shape: last_price, net_change, prev_close_price, ohlc{}, depth{}, timestamp, last_trade_time. */
export function parseV3Quote(key: string, q: Record<string, unknown>): QuoteSnapshot | null {
  const ohlc = (q.ohlc ?? {}) as Record<string, unknown>;
  const depth = (q.depth ?? {}) as Record<string, unknown>;
  const bidLevels = levelsFrom(depth.buy);
  const askLevels = levelsFrom(depth.sell);
  const ltp = num(q.last_price);
  const prevClose = num(q.prev_close_price) ?? num(ohlc.close);
  const netChange = num(q.net_change);
  return {
    instrumentKey: (q.instrument_token as string) ?? key.replace(":", "|"),
    ltp,
    change: netChange ?? (ltp !== null && prevClose !== null ? ltp - prevClose : null),
    open: num(ohlc.open),
    high: num(ohlc.high),
    low: num(ohlc.low),
    prevClose,
    volume: num(q.volume) ?? num(ohlc.volume),
    oi: num(q.oi) === 0 ? 0 : num(q.oi),
    avgPrice: num(q.average_price),
    lastQty: null,
    bidLevels,
    askLevels,
    totalBidQty: num(q.total_buy_quantity) ?? totalsOf(bidLevels),
    totalAskQty: num(q.total_sell_quantity) ?? totalsOf(askLevels),
    lastTradeTimestamp: readTimestamp(q.last_trade_time),
    networkTimestamp: readTimestamp(q.timestamp),
    source: "market-quote/v3",
    raw: { ...q },
  };
}

/** V2 shape: last_price, ohlc{}, depth/market_depth, ohlc.close as previous close. */
export function parseV2Quote(key: string, q: Record<string, unknown>): QuoteSnapshot | null {
  const ohlc = (q.ohlc ?? {}) as Record<string, unknown>;
  const depth = (q.depth ?? q.market_depth ?? {}) as Record<string, unknown>;
  const bidLevels = levelsFrom(depth.buy);
  const askLevels = levelsFrom(depth.sell);
  const ltp = num(q.last_price);
  const prevClose = num(ohlc.close);
  return {
    instrumentKey: key,
    ltp,
    change: ltp !== null && prevClose !== null ? ltp - prevClose : null,
    open: num(ohlc.open),
    high: num(ohlc.high),
    low: num(ohlc.low),
    prevClose,
    volume: num(q.volume) ?? num(q.total_quantity) ?? num(ohlc.volume),
    oi: num(q.oi),
    avgPrice: num(q.average_price),
    lastQty: num(q.last_quantity),
    bidLevels,
    askLevels,
    totalBidQty: num(q.total_buy_quantity) ?? totalsOf(bidLevels),
    totalAskQty: num(q.total_sell_quantity) ?? totalsOf(askLevels),
    lastTradeTimestamp: readTimestamp(q.last_trade_timestamp),
    networkTimestamp: readTimestamp(q.network_quotes_timestamp) ?? readTimestamp(q.feed_timestamp),
    source: "market-quote/v2",
    raw: { ...q },
  };
}

/** Some Upstox envelopes arrive pre-unwrapped by the client, some do not. */
export function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    for (const key of ["data", "items", "candles", "rows"]) {
      if (Array.isArray(rec[key])) return rec[key] as unknown[];
    }
  }
  return [];
}

function parseLeg(leg: unknown, fallbackKey: string | null, fallbackSymbol: string | null): OptionLeg | null {
  if (!leg || typeof leg !== "object") return null;
  const o = leg as Record<string, unknown>;
  const md = (o.market_data ?? {}) as Record<string, unknown>;
  const greeks = (o.option_greeks ?? {}) as Record<string, unknown>;
  const bid = num(md.bid_price);
  const ask = num(md.ask_price);
  const ltp = num(md.ltp);
  return {
    instrumentKey: (o.instrument_key as string) ?? fallbackKey,
    tradingsymbol: (o.tradingsymbol as string) ?? fallbackSymbol,
    ltp,
    prevClose: num(md.close_price) ?? num(md.prev_close),
    bidPrice: bid,
    askPrice: ask,
    bidQty: num(md.bid_qty),
    askQty: num(md.ask_qty),
    volume: num(md.volume),
    oi: num(md.oi),
    prevOi: num(md.prev_oi),
    iv: num(greeks.iv),
    delta: num(greeks.delta),
    gamma: num(greeks.gamma),
    theta: num(greeks.theta),
    vega: num(greeks.vega),
    pop: num(greeks.pop),
    bidAskSpreadPct: bid !== null && ask !== null && ltp ? ((ask - bid) / ltp) * 100 : null,
  };
}

/**
 * Upstox Option Chain V2 — the only supported source of OI + Greeks together.
 * The response envelope is unwrapped by the REST client, so the array may
 * arrive either directly or nested; both are handled explicitly.
 */
export function parseOptionChainEnvelope(value: unknown, fallbackExpiry: string): OptionChainSnapshot {
  const rows = asArray(value);
  const parsed: OptionChainRow[] = rows.map((r) => {
    const o = r as Record<string, unknown>;
    const strike = num(o.strike_price) ?? num(o.strike);
    const call = parseLeg(o.call_options, null, null);
    const put = parseLeg(o.put_options, null, null);
    const analysis = (o.put_call_option_analysis ?? {}) as Record<string, unknown>;
    return {
      strike: strike ?? 0,
      expiry: (o.expiry_date as string) ?? fallbackExpiry,
      call,
      put,
      pcr: num(analysis.pcr),
      pci: num(analysis.pci),
    };
  });
  const strikes = parsed.map((r) => r.strike).filter((x) => x > 0);
  return {
    underlyingKey: "",
    expiry: fallbackExpiry,
    rows: parsed.filter((r) => r.strike > 0),
    capturedAt: new Date(),
    sourceTimestamp: null,
    atmStrike: null,
    _allStrikes: strikes,
  } as OptionChainSnapshot;
}

export async function fetchOptionChain(
  underlyingKey: string,
  expiry: string,
  token: string,
): Promise<OptionChainSnapshot> {
  const data = await upstoxRequest<unknown>({
    path: "/v2/option/chain",
    query: { instrument_key: underlyingKey, expiry_date: expiry },
    token,
    key: `chain:${underlyingKey}:${expiry}`,
    retries: 1,
    timeoutMs: 15_000,
  });
  const snapshot = parseOptionChainEnvelope(data, expiry);
  snapshot.underlyingKey = underlyingKey;
  return snapshot;
}

export type OptionContractRow = {
  tradingsymbol: string;
  instrumentKey: string;
  strike: number;
  expiry: string;
  optionType: "CE" | "PE";
  lotSize: number | null;
};

/** Upstox Option Contract V2 — contract availability validation. */
export async function fetchOptionContracts(underlyingKey: string, expiry: string, token: string) {
  const data = await upstoxRequest<{ data?: unknown[] }>({
    path: "/v2/option/contract",
    query: { instrument_key: underlyingKey, expiry_date: expiry },
    token,
    key: `contracts:${underlyingKey}:${expiry}`,
    retries: 1,
  });
  const rows = asArray(data);
  return rows.map((r) => {
    const o = r as Record<string, unknown>;
    return {
      tradingsymbol: String(o.tradingsymbol ?? ""),
      instrumentKey: String(o.instrument_key ?? ""),
      strike: num(o.strike) ?? num(o.strike_price) ?? 0,
      expiry: String(o.expiry ?? expiry),
      optionType: String(o.instrument_type ?? "").toUpperCase() === "CE" ? ("CE" as const) : ("PE" as const),
      lotSize: num(o.lot_size) ?? num(o.lot_size_v2),
    };
  });
}
