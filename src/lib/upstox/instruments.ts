import zlib from "node:zlib";
import Papa from "papaparse";
import { ENGINE_CONFIG, DEFAULT_STOCKS } from "@/lib/config";
import { istDateString } from "@/lib/time";
import { upstoxRequest, UpstoxError } from "@/lib/upstox/client";

/**
 * Upstox instrument master.
 *
 * The official asset files are served as a JSON array of objects (historically
 * CSV). Real field names observed on the live file:
 *   segment, name, exchange, instrument_type, instrument_key, exchange_token,
 *   lot_size, tick_size, trading_symbol, and for derivatives:
 *   expiry (epoch ms), strike_price, underlying_symbol, underlying_key,
 *   asset_symbol, asset_key, weekly
 *
 * Index spot rows live in segment NSE_INDEX / BSE_INDEX with
 * instrument_type = "INDEX", e.g. NSE_INDEX|Nifty 50, NSE_INDEX|Nifty Bank,
 * BSE_INDEX|SENSEX.
 *
 * Derivative contracts expose `underlying_key`, which is the exact spot
 * instrument key — resolution uses that instead of symbol-prefix matching so
 * NIFTY can never be confused with BANKNIFTY.
 */
export type InstrumentRow = {
  instrumentKey: string;
  exchangeToken: string;
  tradingsymbol: string;
  name: string;
  expiry: string | null;
  expiryMs: number | null;
  strike: number | null;
  lotSize: number | null;
  instrumentType: string;
  segment: string;
  exchange: string;
  underlyingSymbol: string | null;
  underlyingKey: string | null;
  weekly: boolean | null;
};

export type ResolvedUnderlying = {
  symbol: string;
  short: string;
  isIndex: boolean;
  spotKey: string;
  spotTradingsymbol: string;
  lotSize: number | null;
};

export type ResolvedFutures = {
  instrumentKey: string;
  tradingsymbol: string;
  expiry: string;
  lotSize: number | null;
};

export type OptionContract = {
  instrumentKey: string;
  tradingsymbol: string;
  expiry: string;
  strike: number;
  optionType: "CE" | "PE";
  lotSize: number | null;
};

export type Master = {
  loadedAt: number;
  rows: InstrumentRow[];
  sources: string[];
  parseMode: "json_array" | "ndjson" | "csv";
};

type MasterCache = { current: Master | null };
const globalForMaster = globalThis as typeof globalThis & { __deInstrumentMaster?: MasterCache };
const masterCache: MasterCache = (globalForMaster.__deInstrumentMaster ??= { current: null });

export const UNIVERSE_ALIASES: Record<string, { symbol: string; short: string; aliases: string[]; index: boolean }> = {
  "NIFTY 50": {
    symbol: "NIFTY 50",
    short: "NIFTY",
    aliases: ["NIFTY 50", "NIFTY50", "NIFTY", "NIFTY 50 INDEX"],
    index: true,
  },
  SENSEX: {
    symbol: "SENSEX",
    short: "SENSEX",
    aliases: ["SENSEX", "BSE SENSEX", "BSE SENSEX 30", "SENS30"],
    index: true,
  },
  "NIFTY BANK": {
    symbol: "NIFTY BANK",
    short: "BANKNIFTY",
    aliases: ["NIFTY BANK", "BANKNIFTY", "NIFTY BANK INDEX", "NIFTYBANK", "NIFTY BNK"],
    index: true,
  },
};

function norm(v: string | null | undefined): string {
  return (v ?? "").trim().toUpperCase().replace(/\s+/g, " ");
}

type MasterRow = Record<string, unknown>;

function str(r: MasterRow, key: string): string {
  const v = r[key];
  if (typeof v === "string") return v;
  if (typeof v === "number") return String(v);
  return "";
}

function nOrNull(r: MasterRow, ...keys: string[]): number | null {
  for (const k of keys) {
    const v = r[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

/** Epoch-ms expiry (or an ISO date string) → YYYY-MM-DD in IST. */
export function expiryToDateString(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    return istDateString(new Date(value));
  }
  if (typeof value === "string") {
    const raw = value.trim();
    if (/^\d{10,14}$/.test(raw)) {
      const ms = raw.length >= 13 ? Number(raw) : Number(raw) * 1000;
      return istDateString(new Date(ms));
    }
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) return istDateString(parsed);
    return raw.slice(0, 10);
  }
  return null;
}

export function parseInstrumentMaster(text: string): { rows: InstrumentRow[]; parseMode: Master["parseMode"] } {
  const trimmed = text.trim();
  const raws: MasterRow[] = [];
  let parseMode: Master["parseMode"] = "csv";

  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as MasterRow[];
    raws.push(...parsed);
    parseMode = "json_array";
  } else if (trimmed.startsWith("{")) {
    for (const line of trimmed.split("\n")) {
      const l = line.trim();
      if (!l) continue;
      try {
        raws.push(JSON.parse(l) as MasterRow);
      } catch {
        // ignore a malformed trailing line rather than dropping the whole file
      }
    }
    parseMode = "ndjson";
  } else {
    const parsed = Papa.parse<Record<string, string>>(trimmed, {
      header: true,
      skipEmptyLines: true,
      transformHeader: (h) => h.trim(),
    });
    raws.push(...parsed.data);
    parseMode = "csv";
  }

  const rows: InstrumentRow[] = [];
  for (const r of raws) {
    const key = str(r, "instrument_key");
    if (!key) continue;
    const expiryMs = nOrNull(r, "expiry");
    rows.push({
      instrumentKey: key,
      exchangeToken: str(r, "exchange_token"),
      tradingsymbol: str(r, "trading_symbol") || str(r, "tradingsymbol"),
      name: str(r, "name"),
      expiry: expiryToDateString(r.expiry),
      expiryMs: expiryMs !== null && expiryMs < 10_000_000_000 ? expiryMs * 1000 : expiryMs,
      strike: nOrNull(r, "strike_price", "strike"),
      lotSize: nOrNull(r, "lot_size"),
      instrumentType: str(r, "instrument_type"),
      segment: str(r, "segment"),
      exchange: str(r, "exchange"),
      underlyingSymbol: str(r, "underlying_symbol") || null,
      underlyingKey: str(r, "underlying_key") || str(r, "asset_key") || null,
      weekly: typeof r.weekly === "boolean" ? (r.weekly as boolean) : null,
    });
  }
  return { rows, parseMode };
}

/** Downloads and parses the official Upstox instrument master for NSE + BSE. */
export async function loadInstrumentMaster(force = false): Promise<Master> {
  const cached = masterCache.current;
  if (!force && cached && Date.now() - cached.loadedAt < ENGINE_CONFIG.rate.instrumentMasterTtlMs) {
    return cached;
  }

  const sources: string[] = [];
  const rows: InstrumentRow[] = [];
  let parseMode: Master["parseMode"] = "csv";

  for (const ex of ["NSE", "BSE"]) {
    const url = `https://assets.upstox.com/market-quote/instruments/exchange/${ex}.json.gz`;
    const res = await fetch(url, { signal: AbortSignal.timeout(60_000), cache: "no-store" });
    if (!res.ok) {
      throw new UpstoxError({
        kind: "server",
        message: `Instrument master download failed for ${ex} (${res.status})`,
        endpoint: url,
        statusCode: res.status,
      });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const text = zlib.gunzipSync(buf).toString("utf8");
    const parsed = parseInstrumentMaster(text);
    rows.push(...parsed.rows);
    parseMode = parsed.parseMode;
    sources.push(url);
  }

  if (rows.length === 0) {
    throw new UpstoxError({
      kind: "parse",
      message: "Instrument master parsed to zero rows",
      endpoint: "instrument-master",
    });
  }

  const master: Master = { loadedAt: Date.now(), rows, sources, parseMode };
  masterCache.current = master;
  return master;
}

export function instrumentMasterStatus() {
  const m = masterCache.current;
  return {
    loaded: Boolean(m),
    loadedAt: m ? new Date(m.loadedAt).toISOString() : null,
    rowCount: m?.rows.length ?? 0,
    parseMode: m?.parseMode ?? null,
    ageMinutes: m ? Math.round((Date.now() - m.loadedAt) / 60000) : null,
  };
}

function expiryIsFuture(expiry: string | null, today: string): boolean {
  return Boolean(expiry && expiry >= today);
}

export function resolveIndexRow(master: Master, alias: { aliases: string[] }): InstrumentRow | undefined {
  const indexRows = master.rows.filter((r) => r.segment === "NSE_INDEX" || r.segment === "BSE_INDEX");
  return (
    indexRows.find((r) => alias.aliases.includes(norm(r.name))) ??
    indexRows.find((r) => alias.aliases.includes(norm(r.tradingsymbol))) ??
    indexRows.find((r) => alias.aliases.includes(norm(r.tradingsymbol).replace(/\s+/g, "")))
  );
}

export async function resolveUnderlying(symbol: string): Promise<ResolvedUnderlying> {
  const master = await loadInstrumentMaster();
  const alias = UNIVERSE_ALIASES[symbol];
  let row: InstrumentRow | undefined;

  if (alias) {
    row = resolveIndexRow(master, alias);
  } else {
    const eq = master.rows.filter((r) => r.segment === "NSE_EQ" && r.instrumentType === "EQ");
    row = eq.find((r) => norm(r.tradingsymbol) === norm(symbol));
    if (!row) {
      row = master.rows.find(
        (r) => (r.segment === "BSE_EQ" || r.segment === "NSE_EQ") && norm(r.tradingsymbol) === norm(symbol),
      );
    }
  }

  if (!row) {
    throw new UpstoxError({
      kind: "client",
      message: `Unable to resolve "${symbol}" in the Upstox instrument master`,
      endpoint: "instrument-master",
    });
  }

  return {
    symbol: alias ? alias.symbol : norm(row.tradingsymbol),
    short: alias ? alias.short : norm(row.tradingsymbol).replace(/\s+/g, ""),
    isIndex: Boolean(alias) || row.instrumentType === "INDEX",
    spotKey: row.instrumentKey,
    spotTradingsymbol: row.tradingsymbol,
    lotSize: row.lotSize,
  };
}

/**
 * Nearest-to-expiry liquid futures contract, resolved by the contract's exact
 * `underlying_key` (never by symbol prefix, which would collide NIFTY with
 * BANKNIFTY).
 */
export type FuturesResolution = {
  contract: ResolvedFutures | null;
  /** Always populated when contract is null so the limitation is explainable. */
  reason: string;
  counts: { foRows: number; futRows: number; underlyingMatches: number; notExpired: number };
};

/**
 * Nearest-to-expiry liquid futures contract, resolved by the contract's exact
 * `underlying_key` (never by symbol prefix, which would collide NIFTY with
 * BANKNIFTY). Reports the rejection reason instead of silently returning null.
 */
export async function resolveFuturesWithReason(symbol: string): Promise<FuturesResolution> {
  const master = await loadInstrumentMaster();
  const und = await resolveUnderlying(symbol);
  const today = istDateString(new Date());

  const foRows = master.rows.filter((r) => r.segment === "NSE_FO" || r.segment === "BSE_FO");
  const futRows = foRows.filter((r) => r.instrumentType === "FUT");
  const underlyingMatches = futRows.filter(
    (r) => r.underlyingKey === und.spotKey || r.underlyingSymbol === und.short,
  );
  const notExpired = underlyingMatches.filter((r) => expiryIsFuture(r.expiry, today));

  const counts = {
    foRows: foRows.length,
    futRows: futRows.length,
    underlyingMatches: underlyingMatches.length,
    notExpired: notExpired.length,
  };

  if (notExpired.length === 0) {
    let reason: string;
    if (futRows.length === 0) {
      reason = `Instrument master contains no FUT contracts at all (${foRows.length} F&O rows)`;
    } else if (underlyingMatches.length === 0) {
      reason = `No futures contract matches this underlying: ${futRows.length} FUT contracts exist, none carries underlying_key "${und.spotKey}" or underlying_symbol "${und.short}"`;
    } else {
      reason = `${underlyingMatches.length} futures contract(s) match underlying "${und.short}" but all are expired relative to ${today}: ${underlyingMatches
        .slice(0, 5)
        .map((r) => `${r.tradingsymbol}(${r.expiry})`)
        .join(", ")}`;
    }
    return { contract: null, reason, counts };
  }

  notExpired.sort((a, b) => String(a.expiry).localeCompare(String(b.expiry)));
  const nearest = notExpired[0];
  return {
    contract: {
      instrumentKey: nearest.instrumentKey,
      tradingsymbol: nearest.tradingsymbol,
      expiry: String(nearest.expiry),
      lotSize: nearest.lotSize,
    },
    reason: `${nearest.tradingsymbol} expiring ${nearest.expiry} selected from ${notExpired.length} active contract(s)`,
    counts,
  };
}

/** Convenience wrapper preserving the original boolean-style contract. */
export async function resolveFutures(symbol: string): Promise<ResolvedFutures | null> {
  return (await resolveFuturesWithReason(symbol)).contract;
}

export type ExpiryList = {
  expiries: Array<{ date: string; kind: "weekly" | "monthly" | "quarterly"; isCurrent: boolean; isNext: boolean }>;
  current: string | null;
  next: string | null;
  isExpiryDay: boolean;
};

/** Expiry calendar derived from actually listed option contracts for this underlying. */
export async function resolveExpiries(symbol: string): Promise<ExpiryList> {
  const master = await loadInstrumentMaster();
  const und = await resolveUnderlying(symbol);
  const today = istDateString(new Date());
  const contracts = master.rows.filter(
    (r) =>
      (r.segment === "NSE_FO" || r.segment === "BSE_FO") &&
      (r.instrumentType === "CE" || r.instrumentType === "PE") &&
      (r.underlyingKey === und.spotKey || r.underlyingSymbol === und.short) &&
      expiryIsFuture(r.expiry, today),
  );
  const dates = Array.from(new Set(contracts.map((r) => String(r.expiry)))).sort();

  const monthLast = new Map<string, string>();
  for (const d of dates) {
    const key = d.slice(0, 7);
    const prev = monthLast.get(key);
    if (!prev || d > prev) monthLast.set(key, d);
  }

  const expiries = dates.map((d) => {
    const isMonthLast = monthLast.get(d.slice(0, 7)) === d;
    const day = Number(d.slice(8, 10));
    return {
      date: d,
      kind: (isMonthLast && day >= 25 ? "monthly" : isMonthLast ? "quarterly" : "weekly") as
        | "weekly"
        | "monthly"
        | "quarterly",
      isCurrent: d === dates[0],
      isNext: d === dates[1],
    };
  });

  return {
    expiries,
    current: dates[0] ?? null,
    next: dates[1] ?? null,
    isExpiryDay: dates[0] === today,
  };
}

export async function resolveOptionContracts(symbol: string, expiry: string): Promise<OptionContract[]> {
  const master = await loadInstrumentMaster();
  const und = await resolveUnderlying(symbol);
  return master.rows
    .filter(
      (r) =>
        (r.segment === "NSE_FO" || r.segment === "BSE_FO") &&
        (r.instrumentType === "CE" || r.instrumentType === "PE") &&
        (r.underlyingKey === und.spotKey || r.underlyingSymbol === und.short) &&
        String(r.expiry) === expiry &&
        r.strike !== null,
    )
    .map((r) => ({
      instrumentKey: r.instrumentKey,
      tradingsymbol: r.tradingsymbol,
      expiry: String(r.expiry),
      strike: Number(r.strike),
      optionType: r.instrumentType === "CE" ? ("CE" as const) : ("PE" as const),
      lotSize: r.lotSize,
    }));
}

export type TradableInstrument = {
  symbol: string;
  label: string;
  spotKey: string;
  isIndex: boolean;
  hasFutures: boolean;
  hasOptions: boolean;
  lotSize: number | null;
  futuresKey: string | null;
  futuresSymbol: string | null;
  futuresExpiry: string | null;
};

/** Complete active NSE F&O underlying universe from the official instrument master. */
export async function listTradableInstruments(): Promise<TradableInstrument[]> {
  const master = await loadInstrumentMaster();
  const today = istDateString(new Date());
  const activeFo = master.rows.filter((r) =>
    r.segment === "NSE_FO" && expiryIsFuture(r.expiry, today) &&
    (r.instrumentType === "FUT" || r.instrumentType === "CE" || r.instrumentType === "PE")
  );
  const activeIndexFo = master.rows.filter((r) =>
    r.segment === "BSE_FO" && expiryIsFuture(r.expiry, today) &&
    (r.instrumentType === "FUT" || r.instrumentType === "CE" || r.instrumentType === "PE")
  );
  const groups = new Map<string, InstrumentRow[]>();
  for (const row of activeFo) {
    const key = row.underlyingKey || `SYMBOL:${norm(row.underlyingSymbol)}`;
    if (!key) continue;
    const rows = groups.get(key) ?? [];
    rows.push(row); groups.set(key, rows);
  }
  const eqByKey = new Map(master.rows.filter(r => r.segment === "NSE_EQ" && r.instrumentType === "EQ").map(r => [r.instrumentKey,r]));
  const eqBySymbol = new Map(master.rows.filter(r => r.segment === "NSE_EQ" && r.instrumentType === "EQ").map(r => [norm(r.tradingsymbol),r]));
  const out: TradableInstrument[] = [];
  for (const [underlyingKey, contracts] of groups) {
    const first = contracts[0];
    const eq = eqByKey.get(underlyingKey) ?? eqBySymbol.get(norm(first.underlyingSymbol));
    if (!eq) continue;
    out.push({
      symbol: norm(eq.tradingsymbol), label: norm(eq.tradingsymbol), spotKey: eq.instrumentKey, isIndex: false,
      hasFutures: contracts.some(r => r.instrumentType === "FUT"),
      hasOptions: contracts.some(r => r.instrumentType === "CE" || r.instrumentType === "PE"),
      lotSize: contracts.find(r => r.lotSize)?.lotSize ?? eq.lotSize,
      futuresKey: contracts.filter(r=>r.instrumentType === "FUT").sort((a,b)=>String(a.expiry).localeCompare(String(b.expiry)))[0]?.instrumentKey ?? null,
      futuresSymbol: contracts.filter(r=>r.instrumentType === "FUT").sort((a,b)=>String(a.expiry).localeCompare(String(b.expiry)))[0]?.tradingsymbol ?? null,
      futuresExpiry: contracts.filter(r=>r.instrumentType === "FUT").sort((a,b)=>String(a.expiry).localeCompare(String(b.expiry)))[0]?.expiry ?? null,
    });
  }
  // Add supported index underlyings only when the instrument master contains live listed F&O contracts.
  for (const key of Object.keys(UNIVERSE_ALIASES)) {
    const alias = UNIVERSE_ALIASES[key];
    const und = resolveIndexRow(master, alias);
    if (!und) continue;
    const indexContracts = [...activeFo,...activeIndexFo];
    const contracts = indexContracts.filter(r => r.underlyingKey === und.instrumentKey || norm(r.underlyingSymbol) === alias.short);
    if (!contracts.length) continue;
    out.push({symbol:alias.symbol,label:alias.short,spotKey:und.instrumentKey,isIndex:true,
      hasFutures:contracts.some(r=>r.instrumentType === "FUT"),hasOptions:contracts.some(r=>r.instrumentType === "CE" || r.instrumentType === "PE"),
      lotSize:contracts.find(r=>r.lotSize)?.lotSize ?? und.lotSize,
      futuresKey:contracts.filter(r=>r.instrumentType === "FUT").sort((a,b)=>String(a.expiry).localeCompare(String(b.expiry)))[0]?.instrumentKey ?? null,
      futuresSymbol:contracts.filter(r=>r.instrumentType === "FUT").sort((a,b)=>String(a.expiry).localeCompare(String(b.expiry)))[0]?.tradingsymbol ?? null,
      futuresExpiry:contracts.filter(r=>r.instrumentType === "FUT").sort((a,b)=>String(a.expiry).localeCompare(String(b.expiry)))[0]?.expiry ?? null});
  }
  return out.sort((a,b)=>a.symbol.localeCompare(b.symbol));
}

export function hasInstrumentCache(): boolean {
  return Boolean(masterCache.current);
}
