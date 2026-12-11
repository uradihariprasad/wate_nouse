import { loadInstrumentMaster, instrumentMasterStatus, resolveUnderlying, resolveFuturesWithReason, resolveExpiries, resolveOptionContracts, parseInstrumentMaster, UNIVERSE_ALIASES, type InstrumentRow } from "@/lib/upstox/instruments";
import { fetchHistoricalCandles, fetchIntradayCandles, fetchQuotes, fetchOptionChain, type QuoteSnapshot, type OptionChainSnapshot } from "@/lib/upstox/marketData";
import { getAccessToken, getAuthSession } from "@/lib/session";
import { apiLedger, rateScheduler } from "@/lib/upstox/client";
import { istDateString } from "@/lib/time";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

type Stage = {
  stage: string;
  ok: boolean;
  detail: string;
  data?: Record<string, unknown>;
  durationMs: number;
};

/**
 * GET /api/diagnostics
 * Runs the real data pipeline stage by stage and reports exactly where it stops.
 * Never fabricates a value: a failed stage is reported with the provider error.
 */
export async function GET(request: Request) {
  const started = Date.now();
  const stages: Stage[] = [];
  const url = new URL(request.url);
  const symbolParam = url.searchParams.get("symbol") ?? "NIFTY 50";
  const session = await getAuthSession();
  const token = await getAccessToken();

  /* ---------------------------- stage 1: instrument master ---------------------------- */
  let master = { rows: [] as InstrumentRow[] };
  const t0 = Date.now();
  try {
    const m = await loadInstrumentMaster();
    master = { rows: m.rows };
    stages.push({
      stage: "instrument_master",
      ok: true,
      detail: `${m.rows.length} contracts parsed (${m.parseMode}) from ${m.sources.length} exchange file(s)`,
      data: {
        rowCount: m.rows.length,
        parseMode: m.parseMode,
        sources: m.sources,
        indexRows: m.rows.filter((r) => r.segment === "NSE_INDEX" || r.segment === "BSE_INDEX").length,
        futuresRows: m.rows.filter((r) => r.instrumentType === "FUT").length,
        optionRows: m.rows.filter((r) => r.instrumentType === "CE" || r.instrumentType === "PE").length,
      },
      durationMs: Date.now() - t0,
    });
  } catch (err) {
    stages.push({
      stage: "instrument_master",
      ok: false,
      detail: err instanceof Error ? `${err.message}` : String(err),
      durationMs: Date.now() - t0,
    });
  }

  /* --------------------------- stage 2: instrument resolution ------------------------- */
  const t1 = Date.now();
  const resolutions: Array<Record<string, unknown>> = [];
  try {
    for (const key of Object.keys(UNIVERSE_ALIASES)) {
      try {
        const und = await resolveUnderlying(key);
        const fut = (await resolveFuturesWithReason(key)).contract;
        const exp = await resolveExpiries(key);
        resolutions.push({
          symbol: key,
          ok: true,
          spotKey: und.spotKey,
          spotTradingsymbol: und.spotTradingsymbol,
          futures: fut ? `${fut.tradingsymbol} (${fut.expiry})` : null,
          optionExpiry: exp.current,
          expiryCount: exp.expiries.length,
          isExpiryDay: exp.isExpiryDay,
        });
      } catch (err) {
        resolutions.push({ symbol: key, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    stages.push({
      stage: "instrument_resolution",
      ok: resolutions.some((r) => r.ok === true),
      detail: `${resolutions.filter((r) => r.ok === true).length}/${resolutions.length} index underlyings resolved`,
      data: { resolutions },
      durationMs: Date.now() - t1,
    });
  } catch (err) {
    stages.push({
      stage: "instrument_resolution",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - t1,
    });
  }

  /* ------------------------------ stage 3: authentication ----------------------------- */
  stages.push({
    stage: "authentication",
    ok: Boolean(token),
    detail: token
      ? `Upstox session active for ${session?.profile?.userName ?? session?.profile?.userId ?? "user"} (token held server-side only)`
      : "No authenticated Upstox session — paste a valid access token at /login",
    durationMs: 0,
  });

  const rest = { spotOk: false, spotError: null as string | null, futuresOk: false, futuresError: null as string | null, candleOk: false, candleError: null as string | null, chainOk: false, chainError: null as string | null, chainRows: 0, greeks: false };
  const detail: Record<string, unknown> = {};

  if (token) {
    /* --------------------------- stage 4: spot quote (real REST) ---------------------- */
    let spotKey: string | null = null;
    try {
      const und = await resolveUnderlying(symbolParam);
      spotKey = und.spotKey;
      const t2 = Date.now();
      const quotes: Record<string, QuoteSnapshot> = await fetchQuotes([und.spotKey], token);
      const q = quotes[und.spotKey] ?? Object.values(quotes)[0] ?? null;
      rest.spotOk = Boolean(q && q.ltp !== null);
      if (!rest.spotOk) rest.spotError = q ? "Quote present but LTP missing in the response" : "No quote returned for the resolved spot key";
      stages.push({
        stage: "spot_quote",
        ok: rest.spotOk,
        detail: rest.spotOk
          ? `LTP ${q?.ltp} (source timestamp ${q?.networkTimestamp?.toISOString() ?? q?.lastTradeTimestamp?.toISOString() ?? "not provided"})`
          : (rest.spotError as string),
        data: { spotKey: und.spotKey, keysReturned: Object.keys(quotes), ltp: q?.ltp ?? null, prevClose: q?.prevClose ?? null, depthLevels: q ? q.bidLevels.length + q.askLevels.length : 0 },
        durationMs: Date.now() - t2,
      });
    } catch (err) {
      rest.spotError = err instanceof Error ? err.message : String(err);
      stages.push({ stage: "spot_quote", ok: false, detail: `${rest.spotError} (spotKey=${spotKey})`, durationMs: Date.now() - t1 });
    }

    /* --------------------------- stage 5: futures quote ------------------------------- */
    try {
      const resolution = await resolveFuturesWithReason(symbolParam);
      const fut = resolution.contract;
      const t3 = Date.now();
      if (!fut) {
        rest.futuresError = `No active futures contract resolved for this underlying. ${resolution.reason}`;
        stages.push({ stage: "futures_quote", ok: false, detail: rest.futuresError, durationMs: Date.now() - t3 });
      } else {
        const quotes = await fetchQuotes([fut.instrumentKey], token);
        const q = quotes[fut.instrumentKey] ?? Object.values(quotes)[0] ?? null;
        rest.futuresOk = Boolean(q && q.ltp !== null);
        if (!rest.futuresOk) rest.futuresError = "Futures quote missing LTP";
        stages.push({
          stage: "futures_quote",
          ok: rest.futuresOk,
          detail: rest.futuresOk ? `${fut.tradingsymbol} LTP ${q?.ltp}, OI ${q?.oi ?? "not provided"}` : (rest.futuresError as string),
          data: { futuresKey: fut.instrumentKey, tradingsymbol: fut.tradingsymbol, expiry: fut.expiry, ltp: q?.ltp ?? null, oi: q?.oi ?? null, bidLevels: q?.bidLevels.length ?? 0, askLevels: q?.askLevels.length ?? 0, tbq: q?.totalBidQty ?? null, tsq: q?.totalAskQty ?? null },
          durationMs: Date.now() - t3,
        });
      }
    } catch (err) {
      rest.futuresError = err instanceof Error ? err.message : String(err);
      stages.push({ stage: "futures_quote", ok: false, detail: rest.futuresError, durationMs: 0 });
    }

    /* --------------------------- stage 6: candles (real REST) ------------------------- */
    try {
      const und = await resolveUnderlying(symbolParam);
      const t4 = Date.now();
      const today = istDateString(new Date());
      const hist = await fetchHistoricalCandles(und.spotKey, { unit: "minutes", interval: 5, from: istDateString(new Date(Date.now() - 10 * 86_400_000)), to: today }, token);
      const intraday = await fetchIntradayCandles(und.spotKey, "1minute", token);
      rest.candleOk = hist.length > 0 || intraday.length > 0;
      if (!rest.candleOk) rest.candleError = "Upstox returned zero candles for both historical and intraday endpoints";
      stages.push({
        stage: "candles",
        ok: rest.candleOk,
        detail: rest.candleOk ? `${hist.length} historical 5m candles + ${intraday.length} intraday 1m candles` : (rest.candleError as string),
        data: { historical5m: hist.length, intraday1m: intraday.length, latest: hist.length ? hist[hist.length - 1].timestamp : null },
        durationMs: Date.now() - t4,
      });
    } catch (err) {
      rest.candleError = err instanceof Error ? err.message : String(err);
      stages.push({ stage: "candles", ok: false, detail: rest.candleError, durationMs: 0 });
    }

    /* --------------------------- stage 7: option chain -------------------------------- */
    try {
      const und = await resolveUnderlying(symbolParam);
      const exp = await resolveExpiries(symbolParam);
      const t5 = Date.now();
      if (!exp.current) {
        rest.chainError = "No option expiry resolved from the instrument master for this underlying";
        stages.push({ stage: "option_chain", ok: false, detail: rest.chainError, durationMs: Date.now() - t5 });
      } else {
        const chain: OptionChainSnapshot = await fetchOptionChain(und.spotKey, exp.current, token);
        rest.chainOk = chain.rows.length > 0;
        rest.chainRows = chain.rows.length;
        rest.greeks = chain.rows.some((r) => (r.call?.delta ?? null) !== null || (r.put?.delta ?? null) !== null);
        if (!rest.chainOk) rest.chainError = "Option chain endpoint returned zero strike rows";
        stages.push({
          stage: "option_chain",
          ok: rest.chainOk,
          detail: rest.chainOk
            ? `${chain.rows.length} strike rows for expiry ${exp.current}; Greeks present: ${rest.greeks}`
            : (rest.chainError as string),
          data: { expiry: exp.current, strikes: chain.rows.length, sampleStrike: chain.rows[Math.floor(chain.rows.length / 2)] ?? null, greeksPresent: rest.greeks },
          durationMs: Date.now() - t5,
        });
      }
    } catch (err) {
      rest.chainError = err instanceof Error ? err.message : String(err);
      stages.push({ stage: "option_chain", ok: false, detail: rest.chainError, durationMs: 0 });
    }
  }

  detail.rateLimit = rateScheduler().status();
  detail.apiCounts = apiLedger().counts;
  detail.master = instrumentMasterStatus();

  const ok = stages.every((s) => s.ok);
  const parseProbe = (() => {
    // Proves the parser handles the live format without inventing market data.
    try {
      const sample = `[{"segment":"NSE_INDEX","name":"Nifty 50","exchange":"NSE","instrument_type":"INDEX","instrument_key":"NSE_INDEX|Nifty 50","exchange_token":"26000","trading_symbol":"NIFTY"},{"weekly":true,"segment":"NSE_FO","name":"NIFTY","exchange":"NSE","expiry":1797964199000,"instrument_type":"CE","underlying_symbol":"NIFTY","underlying_key":"NSE_INDEX|Nifty 50","instrument_key":"NSE_FO|59306","lot_size":65,"trading_symbol":"NIFTY 28700 CE 22 DEC 26","strike_price":28700.0}]`;
      const parsed = parseInstrumentMaster(sample);
      return { ok: parsed.rows.length === 2 && parsed.parseMode === "json_array", detail: `${parsed.rows.length} rows, mode ${parsed.parseMode}, expiry ${parsed.rows[1]?.expiry ?? "n/a"}` };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : String(err) };
    }
  })();

  return Response.json(
    {
      ok,
      symbol: symbolParam,
      authenticated: Boolean(token),
      stages,
      rest,
      parseProbe,
      detail,
      elapsedMs: Date.now() - started,
      note: "Every stage runs against the live Upstox endpoints. A stage that the provider does not support is reported as not ok with the real reason — nothing is simulated.",
    },
    { status: ok ? 200 : 200 },
  );
}
