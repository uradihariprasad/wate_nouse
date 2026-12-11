"use client";

import { useEffect, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  createChart,
  CrosshairMode,
  LineStyle,
  type IChartApi,
  type ISeriesApi,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { fmt, type EngineOutput } from "./types";
import { aggregateIntradayCandles, mergeFormingCandle } from "@/lib/chart/timeframes";

type Props = {
  output: EngineOutput | null;
  highlightIds: string[];
};

const SERIES_COLORS: Record<string, string> = {
  support: "#34d399",
  resistance: "#f87171",
};

/** TradingView Lightweight-Charts panel: candles + structural zones + profile references. */
export function ChartPanel({ output, highlightIds }: Props) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const priceLinesRef = useRef<Array<unknown>>([]);
  /** Tracks whether the user has been given an initial fitted viewport. */
  const fittedRef = useRef(false);
  /** Signature of the currently attached price lines, to avoid churn. */
  const lineSigRef = useRef<string>("");
  const [timeframe,setTimeframe] = useState<"1m"|"2m"|"3m"|"5m"|"10m"|"15m">("5m");

  useEffect(() => {
    if (!containerRef.current) return;
    const chart = createChart(containerRef.current, {
      layout: {
        background: { type: ColorType.Solid, color: "#0a0f1a" },
        textColor: "#9fb0c9",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        attributionLogo: false,
      },
      grid: { vertLines: { color: "#141c2b" }, horzLines: { color: "#141c2b" } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: "#1f2a3d" },
      timeScale: { borderColor: "#1f2a3d", timeVisible: true, secondsVisible: false },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { axisPressedMouseMove: { time: true, price: true }, mouseWheel: true, pinch: true },
      height: 460,
      autoSize: true,
    });
    const candles = chart.addSeries(CandlestickSeries, {
      upColor: "#1f7a53",
      downColor: "#8b2b2b",
      borderUpColor: "#2fae75",
      borderDownColor: "#d05353",
      wickUpColor: "#2fae75",
      wickDownColor: "#d05353",
      priceFormat: { type: "price", precision: 2, minMove: 0.01 },
    });
    chartRef.current = chart;
    candleRef.current = candles;
    return () => {
      priceLinesRef.current = [];
      lineSigRef.current = "";
      fittedRef.current = false;
      chart.remove();
      chartRef.current = null;
      candleRef.current = null;
    };
  }, []);

  useEffect(() => {
    const candles = candleRef.current;
    const chart = chartRef.current;
    if (!candles || !chart || !output) return;

    const source = output.chart.baseCandles1m?.length ? output.chart.baseCandles1m : output.chart.candles;
    const minutes = Number(timeframe.replace("m","")) as 1|2|3|5|10|15;
    const selected = aggregateIntradayCandles(source,minutes).slice(-Math.max(400,Math.floor(10_000/minutes)));
    const forming = output.chart.formingCandle1m ?? output.chart.formingCandle;
    const selectedWithForming = mergeFormingCandle(selected,forming,minutes);
    const data = selectedWithForming.filter(c=>Number.isFinite(c.close)&&c.close>0).map(c=>({time:Math.floor(c.time/1000) as UTCTimestamp,open:c.open,high:c.high,low:c.low,close:c.close}));

    candles.setData(data as unknown as Array<{ time: Time; open: number; high: number; low: number; close: number }>);

    /**
     * Price lines are re-attached only when their definition changes. The
     * previous build recreated them on every frame, which produced visible
     * churn on a 10-second cadence.
     */
    const slots = output.selection;
    const styleFor = (id: string | null): { style: LineStyle; width: 1 | 2; title: string } => {
      if (id && slots.immediateSupport === id) return { style: LineStyle.Solid, width: 2, title: "Immediate Support" };
      if (id && slots.primarySupport === id) return { style: LineStyle.Dashed, width: 1, title: "Primary Support" };
      if (id && slots.immediateResistance === id) return { style: LineStyle.Solid, width: 2, title: "Immediate Resistance" };
      if (id && slots.primaryResistance === id) return { style: LineStyle.Dashed, width: 1, title: "Primary Resistance" };
      return { style: LineStyle.Dotted, width: 1, title: "Structural" };
    };

    const addLine = (
      price: number,
      color: string,
      title: string,
      style: LineStyle,
      width: 1 | 2,
    ) => {
      if (!Number.isFinite(price) || price <= 0) return;
      const line = candles.createPriceLine({
        price,
        color,
        lineWidth: width,
        lineStyle: style,
        axisLabelVisible: true,
        title,
      });
      priceLinesRef.current.push(line);
    };

    const sigParts: string[] = [];
    for (const level of output.levels) {
      const s = styleFor(level.id);
      sigParts.push(
        `${level.id}|${level.anchor}|${level.score.base}|${level.state.trend}|${s.title}|${level.zoneHigh}|${level.zoneLow}`,
      );
    }
    for (const line of output.chart.profileLines) sigParts.push(`p|${line.label}|${line.price}`);
    for (const line of output.chart.mappedFuturesLines) sigParts.push(`m|${line.label}|${line.price}`);
    const nextSig = sigParts.join(" ");

    if (nextSig !== lineSigRef.current) {
      for (const line of priceLinesRef.current) {
        try {
          candles.removePriceLine(line as never);
        } catch {
          // line already detached
        }
      }
      priceLinesRef.current = [];

      const profileColors: Record<string, string> = {
        POC: "#facc15",
        VAH: "#38bdf8",
        VAL: "#38bdf8",
        VWAP: "#c084fc",
      };

      for (const level of output.levels) {
        const s = styleFor(level.id);
        const color = SERIES_COLORS[level.kind];
        addLine(
          level.anchor,
          color,
          `${s.title} · ${fmt(level.anchor)} · ${level.score.base}/100 · ${level.state.trend}`,
          s.style,
          s.width,
        );
        addLine(level.zoneHigh, color, `${level.kind === "support" ? "Demand" : "Supply"} zone high ${fmt(level.zoneHigh)}`, LineStyle.SparseDotted, 1);
        addLine(level.zoneLow, color, `Zone low ${fmt(level.zoneLow)}`, LineStyle.SparseDotted, 1);
      }
      for (const line of output.chart.profileLines) {
        addLine(line.price, profileColors[line.label] ?? "#64748b", `${line.label} ${fmt(line.price)}`, LineStyle.LargeDashed, 1);
      }
      for (const line of output.chart.mappedFuturesLines) {
        addLine(line.price, "#fbbf24", `${line.label} ${fmt(line.price)}`, LineStyle.Solid, 1);
      }
      lineSigRef.current = nextSig;
    }

    /**
     * The visible range is set once, focused on the most recent sessions, and
     * is never re-fitted afterwards (re-fitting every frame would yank the
     * user's zoom/pan back each cycle and read as "the chart is not updating").
     *
     * The previous build called fitContent() over the whole 400-candle window,
     * so the current session occupied only a thin sliver at the right edge and
     * today's candles were effectively invisible.
     */
    if (!fittedRef.current && data.length > 0) {
      const lastTime = data[data.length - 1].time as number;
      // Keep the latest two trading sessions visible at every selected timeframe.
      const sessionBars = Math.ceil(750 / minutes);
      const barSeconds = minutes * 60;
      const from = Math.max(data[0].time as number, lastTime - sessionBars * barSeconds);
      chart.timeScale().setVisibleRange({
        from: from as UTCTimestamp,
        to: lastTime as UTCTimestamp,
      });
      fittedRef.current = true;
    }
    }, [output, highlightIds, timeframe]);

  return (
    <section className="min-w-0 overflow-hidden rounded-lg border border-slate-800 bg-[#0a0f1a]">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-4 py-2 text-xs">
        <div className="flex flex-wrap items-center gap-3"><span className="font-semibold uppercase tracking-widest text-slate-300">{output ? `${output.instrument.label} · ${timeframe} candles · session ${output.marketStatus.lastSessionDate ?? "—"}` : "Chart"}</span>
          <div className="flex gap-1">{(["1m","2m","3m","5m","10m","15m"] as const).map(tf=><button key={tf} onClick={()=>{setTimeframe(tf);fittedRef.current=false;}} className={`rounded px-2 py-1 text-[10px] ${timeframe===tf?"bg-sky-700 text-white":"bg-slate-800 text-slate-400 hover:text-white"}`}>{tf}</button>)}</div>
        </div>
        <span className="flex flex-wrap gap-3 text-[11px] text-slate-400">
          <span className="text-emerald-400">support</span>
          <span className="text-rose-400">resistance</span>
          <span className="text-amber-300">POC</span>
          <span className="text-sky-300">VAH/VAL</span>
          <span className="text-fuchsia-300">VWAP</span>
          <span className="text-amber-200">spot-mapped futures levels</span>
        </span>
      </header>
      {output && !output.chart.session.currentSessionCovered ? (
        <p className="border-b border-amber-900/60 bg-amber-950/20 px-4 py-2 text-[11px] text-amber-200">
          {output.chart.session.note}
        </p>
      ) : null}
      <div ref={containerRef} className="h-[340px] w-full touch-pan-y sm:h-[460px]" />
      {output ? (
        <footer className="border-t border-slate-800 px-4 py-2 text-[11px] text-slate-500">
          {Math.ceil((output.chart.baseCandles1m?.length ?? output.chart.candles.length*5) / Number(timeframe.replace("m","")))} aggregated {timeframe} candles
          {(output.chart.formingCandle1m ?? output.chart.formingCandle) ? ` · 1 live-forming candle at ${new Date((output.chart.formingCandle1m ?? output.chart.formingCandle)!.time).toLocaleTimeString("en-GB", { timeZone: "Asia/Kolkata", hour12: false })} IST (display only)` : " · no forming candle"}
          · current IST session: {output.chart.session.candleCount} 5m source candles
          · {output.chart.daily.length} daily candles · structural confirmation uses completed candles only
          · candle source: {output.cadence.structuralScanSource ?? "—"}
        </footer>
      ) : null}
    </section>
  );
}
