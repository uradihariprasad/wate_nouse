"use client";

import { fmt, ago, istTimeOf, LIFECYCLE_LABEL, ORIGIN_LABEL, REACTION_LABEL, TREND_LABEL, type EngineOutput } from "./types";

const kindColor = (kind: string) => (kind === "support" ? "text-emerald-300" : "text-rose-300");
const trendColor = (trend: string) =>
  trend === "strengthening" ? "text-emerald-300" : trend === "weakening" ? "text-rose-300" : trend === "stable" ? "text-slate-300" : "text-amber-300";
const strengthGrade = (score:number) => score>=90?"Very strong":score>=80?"Strong":score>=60?"Moderate":score>=50?"Fragile":score>=30?"Weak":"Very weak / faded";

function Chip({ label, value, tone = "slate" }: { label: string; value: string; tone?: "slate" | "green" | "red" | "amber" | "sky" }) {
  const tones: Record<string, string> = {
    slate: "border-slate-700 bg-slate-900/60 text-slate-200",
    green: "border-emerald-800 bg-emerald-950/40 text-emerald-200",
    red: "border-rose-900 bg-rose-950/40 text-rose-200",
    amber: "border-amber-800 bg-amber-950/40 text-amber-200",
    sky: "border-sky-800 bg-sky-950/40 text-sky-200",
  };
  return (
    <span className={`rounded border px-2 py-0.5 text-[11px] ${tones[tone]}`}>
      <span className="text-slate-400">{label}</span> {value}
    </span>
  );
}

function PillarBar({ label, awarded, max, coverage }: { label: string; awarded: number; max: number; coverage: number }) {
  const width = Math.max(0, Math.min(100, (awarded / max) * 100));
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[11px] text-slate-400">
        <span>{label}</span>
        <span className="font-mono text-slate-200">
          {fmt(awarded)}/{max} · coverage {fmt(coverage, 0)}%
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded bg-slate-800">
        <div className="h-full bg-gradient-to-r from-sky-500 to-emerald-400" style={{ width: `${width}%` }} />
      </div>
    </div>
  );
}

export function LevelCard({
  output,
  slot,
}: {
  output: EngineOutput;
  slot: { role: string; label: string; levelId: string | null; reason: string };
}) {
  const level = output.levels.find((l) => l.id === slot.levelId) ?? null;
  return (
    <article className="flex flex-col gap-3 rounded-lg border border-slate-800 bg-slate-950/70 p-3">
      <header className="flex items-center justify-between">
        <h3 className={`text-sm font-semibold ${level ? kindColor(level.kind) : "text-slate-400"}`}>{slot.label}</h3>
        {level ? <Chip label="Lifecycle" value={LIFECYCLE_LABEL[level.state.lifecycle] ?? level.state.lifecycle} tone="sky" /> : null}
      </header>
      {level ? (
        <>
          <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-slate-300">
            <span className="text-slate-500">Exact price</span>
            <span className="text-right font-mono text-slate-100">{fmt(level.anchor)}</span>
            <span className="text-slate-500">Zone high</span>
            <span className="text-right font-mono">{fmt(level.zoneHigh)}</span>
            <span className="text-slate-500">Zone low</span>
            <span className="text-right font-mono">{fmt(level.zoneLow)}</span>
            <span className="text-slate-500">Distance from CMP</span>
            <span className="text-right font-mono">{level.distanceFromCmpPct === null ? "—" : `${fmt(level.distanceFromCmpPct)}%`}</span>
            <span className="text-slate-500">Structure</span>
            <span className="text-right">{ORIGIN_LABEL[level.originType] ?? level.originType} · {level.timeframe}</span>
            <span className="text-slate-500">Touches</span>
            <span className="text-right font-mono">{level.tests}</span>
            <span className="text-slate-500">Last test</span>
            <span className="text-right">{istTimeOf(level.lastTestAt)} ({ago(level.lastTestAt)})</span>
          </div>

          <div className="space-y-2">
            <PillarBar label="Structural PA" awarded={level.score.pillars.pa.awarded} max={level.score.pillars.pa.max} coverage={level.score.pillars.pa.coverage} />
            <PillarBar label="Buyer/Seller" awarded={level.score.pillars.buyerSeller.awarded} max={level.score.pillars.buyerSeller.max} coverage={level.score.pillars.buyerSeller.coverage} />
            <PillarBar label="Options" awarded={level.score.pillars.options.awarded} max={level.score.pillars.options.max} coverage={level.score.pillars.options.coverage} />
            <PillarBar label="Futures" awarded={level.score.pillars.futures.awarded} max={level.score.pillars.futures.max} coverage={level.score.pillars.futures.coverage} />
            <PillarBar label="Volume Profile" awarded={level.score.pillars.volume.awarded} max={level.score.pillars.volume.max} coverage={level.score.pillars.volume.coverage} />
            <PillarBar label="Price Reaction" awarded={level.score.pillars.reaction.awarded} max={level.score.pillars.reaction.max} coverage={level.score.pillars.reaction.coverage} />
          </div>

          <div className="flex flex-wrap gap-1.5">
            <Chip label="Structural strength" value={`${fmt(level.score.base)}/100 · ${strengthGrade(level.score.base)}`} tone={level.score.base >= 80 ? "green" : level.score.base >= 50 ? "amber" : "red"} />
            <Chip label="Trend" value={TREND_LABEL[level.state.trend] ?? level.state.trend} tone={level.state.trend === "strengthening" ? "green" : level.state.trend === "weakening" ? "red" : "slate"} />
            <Chip label="Reaction" value={REACTION_LABEL[level.state.reaction] ?? level.state.reaction} tone="slate" />
            <Chip label="Coverage" value={`${fmt(level.score.coverage, 0)}%`} tone={level.score.coverage >= 70 ? "green" : "amber"} />
            <Chip label="Bounce eff." value={fmt(level.bounceEfficiency)} tone="slate" />
            {level.state.broken ? <Chip label="Break" value="Confirmed" tone="red" /> : null}
            {level.state.roleReversed ? <Chip label="Flipped from" value={level.state.flippedFrom ?? "—"} tone="amber" /> : null}
          </div>

          <details className="text-[11px] text-slate-400">
            <summary className="cursor-pointer text-slate-300">Evidence audit trail</summary>
            <div className="mt-2 space-y-2">
              {(["pa", "buyerSeller", "options", "futures", "volume", "reaction"] as const).map((k) => (
                <div key={k} className="rounded border border-slate-800 p-2">
                  <p className="mb-1 font-mono text-slate-300">
                    {level.score.pillars[k].label} · awarded {fmt(level.score.pillars[k].awarded)}/{level.score.pillars[k].max}
                  </p>
                  <ul className="space-y-1">
                    {level.score.pillars[k].evidence.map((e, i) => (
                      <li key={`${e.label}-${i}`} className={e.valid ? "" : "text-amber-300/80"}>
                        <span className="text-slate-300">{e.label}:</span> {e.detail}{" "}
                        <span className="text-slate-500">
                          [{e.source} · {e.timestamp ? istTimeOf(e.timestamp) : "no ts"} · +{fmt(e.awarded)}]
                        </span>
                      </li>
                    ))}
                  </ul>
                  {level.score.pillars[k].missing.length ? (
                    <p className="mt-1 text-amber-300/80">Missing: {level.score.pillars[k].missing.join("; ")}</p>
                  ) : null}
                </div>
              ))}
            </div>
          </details>

          <p className="text-[11px] leading-relaxed text-slate-400">{level.reason}</p>
        </>
      ) : (
        <div className="rounded border border-amber-900/60 bg-amber-950/20 p-3 text-[11px] text-amber-200">
          <p className="font-semibold uppercase tracking-wide">No Qualified Level</p>
          <p className="mt-1 text-amber-100/80">{slot.reason}</p>
          <p className="mt-2 text-amber-100/60">
            The engine does not promote an options strike into a structural slot and never invents a level to fill the card.
          </p>
        </div>
      )}
    </article>
  );
}

export function AlertsPanel({ output }: { output: EngineOutput }) {
  if (output.alerts.length === 0) {
    return <p className="text-[11px] text-slate-500">No alerts generated in the current evaluation window.</p>;
  }
  return (
    <ul className="space-y-2">
      {output.alerts.slice(0, 12).map((a) => (
        <li key={a.id} className="rounded border border-slate-800 bg-slate-950/60 p-2">
          <div className="flex items-center justify-between text-[11px]">
            <span
              className={`font-semibold ${
                a.severity === "critical" ? "text-rose-300" : a.severity === "warn" ? "text-amber-300" : "text-sky-300"
              }`}
            >
              {a.title}
            </span>
            <span className="text-slate-500">{istTimeOf(a.at)}</span>
          </div>
          <p className="mt-1 text-[11px] text-slate-300">{a.message}</p>
          <p className="mt-1 text-[10px] uppercase tracking-wide text-slate-500">
            {a.category} · {a.evidence.length} evidence item(s)
          </p>
        </li>
      ))}
    </ul>
  );
}

function Panel({ title, available, unavailable, children }: { title: string; available: boolean; unavailable?: string; children: React.ReactNode }) {
  return (
    <section className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-widest text-slate-300">{title}</h3>
      {available ? children : <p className="text-[11px] text-amber-200/80">{unavailable ?? "Unavailable — the required data source did not provide this field."}</p>}
    </section>
  );
}

function StrikeBars({title,rows,field}:{title:string;rows:Array<{strike:number;ce:number|null;pe:number|null}>;field:string}){
 const max=Math.max(1,...rows.flatMap(x=>[Math.abs(x.ce??0),Math.abs(x.pe??0)]));
 return <div className="rounded border border-slate-800 p-2"><p className="mb-2 text-[10px] font-semibold uppercase tracking-wide text-slate-400">{title}</p><div className="space-y-1">{rows.map(r=><div key={`${field}-${r.strike}`} className="grid grid-cols-[52px_1fr_1fr] items-center gap-2 text-[9px]"><span className="font-mono text-slate-400">{fmt(r.strike,0)}</span><div className="flex items-center gap-1"><div className="h-2 flex-1 rounded bg-slate-900"><div className={`h-2 rounded ${((r.ce??0)>=0)?"bg-emerald-500":"bg-rose-500"}`} style={{width:`${Math.abs(r.ce??0)/max*100}%`}}/></div><span className="w-12 text-right font-mono text-slate-400">{fmt(r.ce,0)}</span></div><div className="flex items-center gap-1"><div className="h-2 flex-1 rounded bg-slate-900"><div className={`h-2 rounded ${((r.pe??0)>=0)?"bg-emerald-500":"bg-rose-500"}`} style={{width:`${Math.abs(r.pe??0)/max*100}%`}}/></div><span className="w-12 text-right font-mono text-slate-400">{fmt(r.pe,0)}</span></div></div>)}</div><div className="mt-1 grid grid-cols-[52px_1fr_1fr] gap-2 text-[9px] text-slate-500"><span/><span>CE</span><span>PE</span></div></div>;
}

export function IntelligencePanels({ output }: { output: EngineOutput }) {
  const o = output;
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <Panel
        title="Options OI Intelligence"
        available={o.options.available}
        unavailable={o.options.reason ?? "No option-chain snapshot available from Upstox."}
      >
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-slate-300">
          <span className="text-slate-500">Expiry</span>
          <span className="text-right font-mono">{o.options.expiry ?? "—"} ({o.options.expiryKind ?? "kind unresolved"})</span>
          <span className="text-slate-500">Expiry day</span>
          <span className="text-right">{o.options.isExpiryDay ? "Yes" : "No"}</span>
          <span className="text-slate-500">ATM strike</span>
          <span className="text-right font-mono">{fmt(o.options.atmStrike)}</span>
          <span className="text-slate-500">Total CE OI</span>
          <span className="text-right font-mono">{fmt(o.options.totalCallOi, 0)}</span>
          <span className="text-slate-500">Total PE OI</span>
          <span className="text-right font-mono">{fmt(o.options.totalPutOi, 0)}</span>
          <span className="text-slate-500">PCR (CE/PE OI)</span>
          <span className="text-right font-mono">{fmt(o.options.pcr, 3)}</span>
          <span className="text-slate-500">Snapshot captured</span>
          <span className="text-right">{ago(o.generatedAt)}</span>
        </div>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-left text-[11px]">
            <thead className="text-slate-500">
              <tr>
                <th className="pr-2">Strike</th>
                <th className="pr-2">CE OI</th>
                <th className="pr-2">CE 5m Δ</th>
                <th className="pr-2">CE LTP</th>
                <th className="pr-2">CE IV</th>
                <th className="pr-2">PE OI</th>
                <th className="pr-2">PE 5m Δ</th>
                <th className="pr-2">PE LTP</th>
                <th>PE IV</th>
              </tr>
            </thead>
            <tbody className="font-mono text-slate-200">
              {o.options.topStrikes.map((s) => (
                <tr key={s.strike} className="border-t border-slate-800/60">
                  <td className="pr-2">{fmt(s.strike, 0)}</td>
                  <td className="pr-2">{fmt(s.callOi, 0)}</td>
                  <td className="pr-2 text-sky-300">{fmt(s.callOiChange5m, 0)}</td>
                  <td className="pr-2">{fmt(s.callLtp)}</td>
                  <td className="pr-2">{fmt(s.callIv)}</td>
                  <td className="pr-2">{fmt(s.putOi, 0)}</td>
                  <td className="pr-2 text-amber-300">{fmt(s.putOiChange5m, 0)}</td>
                  <td className="pr-2">{fmt(s.putLtp)}</td>
                  <td>{fmt(s.putIv)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-3 grid gap-2 md:grid-cols-2">
          <StrikeBars title="5-minute rolling change in OI" field="5m" rows={o.options.topStrikes.map(x=>({strike:x.strike,ce:x.callOiChange5m,pe:x.putOiChange5m}))}/>
          <StrikeBars title="15-minute rolling change in OI" field="15m" rows={o.options.topStrikes.map(x=>({strike:x.strike,ce:x.callOiChange15m,pe:x.putOiChange15m}))}/>
          <StrikeBars title="Session cumulative change in OI" field="session" rows={o.options.topStrikes.map(x=>({strike:x.strike,ce:x.callOiSessionChange,pe:x.putOiSessionChange}))}/>
          <StrikeBars title="Current total OI" field="total" rows={o.options.topStrikes.map(x=>({strike:x.strike,ce:x.callOi,pe:x.putOi}))}/>
        </div>
        <ul className="mt-2 space-y-1 text-[10px] text-slate-500">
          {o.options.notes.map((n) => (
            <li key={n}>· {n}</li>
          ))}
        </ul>
      </Panel>

      <Panel
        title="OI Velocity (timestamped snapshots only)"
        available={o.options.observationIntervalMs !== null}
        unavailable="No repeated option-chain snapshots yet — rolling OI velocity is not published because the provider has not supplied two timestamped observations."
      >
        <p className="text-[11px] text-slate-300">
          Median provider observation interval: <span className="font-mono">{Math.round((o.options.observationIntervalMs ?? 0) / 1000)}s</span> ·
          1-minute velocity {o.options.cadenceSufficientFor1m ? "published" : "withheld (provider cadence is coarser than 60s)"}
        </p>
        <ul className="mt-2 space-y-1 font-mono text-[11px] text-slate-200">
          {o.levels.slice(0, 4).map((l) => {
            const ev = l.score.pillars.options.evidence.find((e) => e.label.includes("OI change"));
            return (
              <li key={l.id}>
                {l.kind === "support" ? "SUP" : "RES"} {fmt(l.anchor)} · {ev ? ev.detail : "no OI evidence"}
              </li>
            );
          })}
        </ul>
      </Panel>

      <Panel
        title="Premium Reaction (Greeks-aware residual)"
        available={o.levels.some((l) => l.score.pillars.options.evidence.some((e) => e.label.startsWith("Premium reaction") && e.valid))}
        unavailable="Premium residual requires two timestamped premium observations with provider Greeks and a synchronized underlying price."
      >
        <ul className="space-y-1 text-[11px] text-slate-300">
          {o.levels
            .filter((l) => l.score.pillars.options.evidence.some((e) => e.label.startsWith("Premium reaction")))
            .map((l) => (
              <li key={l.id} className="rounded border border-slate-800 p-2">
                <span className={kindColor(l.kind)}>
                  {l.kind === "support" ? "Support" : "Resistance"} {fmt(l.anchor)}
                </span>
                <span className="ml-2">{l.score.pillars.options.evidence.find((e) => e.label.startsWith("Premium reaction"))?.detail}</span>
              </li>
            ))}
        </ul>
        <p className="mt-2 text-[10px] text-slate-500">
          R = ΔP_actual − (Δ·ΔS + ½Γ·ΔS² + Vega·ΔIV + Θ·Δt). Provider unit conventions are disclosed on each level card. Premium decay alone is never
          interpreted as proof of writing or absorption.
        </p>
      </Panel>

      <Panel
        title="Futures Order Flow & Basis Mapping"
        available={Boolean(o.futures)}
        unavailable={o.futures ? "" : "No futures contract resolved for this underlying — futures depth and basis mapping are disabled."}
      >
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-slate-300">
          <span className="text-slate-500">Contract</span>
          <span className="text-right font-mono">{o.futures?.tradingsymbol ?? "—"}</span>
          <span className="text-slate-500">Expiry</span>
          <span className="text-right font-mono">{o.futures?.expiry ?? "—"}</span>
          <span className="text-slate-500">Futures LTP</span>
          <span className="text-right font-mono">{fmt(o.futures?.ltp)}</span>
          <span className="text-slate-500">Futures OI</span>
          <span className="text-right font-mono">{fmt(o.futures?.oi, 0)}</span>
          <span className="text-slate-500">Quote age</span>
          <span className="text-right">{ago(o.futures?.sourceTimestamp ?? null)}</span>
        </div>
        <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-slate-300">
          <span className="text-slate-500">Basis (F − S)</span>
          <span className="text-right font-mono">{fmt(o.basis?.basis)}</span>
          <span className="text-slate-500">Smoothed basis</span>
          <span className="text-right font-mono">{fmt(o.basis?.smoothedBasis)}</span>
          <span className="text-slate-500">Basis σ</span>
          <span className="text-right font-mono">{fmt(o.basis?.basisStdev)}</span>
          <span className="text-slate-500">Mapping confidence</span>
          <span className="text-right font-mono">{fmt(o.basis?.mappingConfidence, 1)}%</span>
          <span className="text-slate-500">Timestamp skew</span>
          <span className="text-right font-mono">{o.basis?.lastTimestampSkewMs === null ? "—" : `${o.basis?.lastTimestampSkewMs}ms`}</span>
          <span className="text-slate-500">Observations</span>
          <span className="text-right font-mono">{o.basis?.samples ?? 0}</span>
        </div>
        {o.volume.mappedLevels.length ? (
          <ul className="mt-2 space-y-1 font-mono text-[11px] text-amber-200/90">
            {o.volume.mappedLevels.map((m) => (
              <li key={m.label}>
                {m.label}: futures {fmt(m.futuresPrice)} → spot-mapped {fmt(m.mappedSpot)}
              </li>
            ))}
          </ul>
        ) : null}
        <p className="mt-2 text-[10px] text-slate-500">
          Order-book imbalance = (TBQ − TSQ) / (TBQ + TSQ). Displayed depth is not guaranteed executable liquidity.
        </p>
      </Panel>

      <Panel
        title="Volume Profile"
        available={o.volume.available}
        unavailable="No session volume profile: insufficient session candles or no volume source for this instrument."
      >
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-slate-300">
          <span className="text-slate-500">Source</span>
          <span className="text-right">{o.volume.sourceLabel}</span>
          <span className="text-slate-500">POC</span>
          <span className="text-right font-mono text-amber-200">{fmt(o.volume.poc)}</span>
          <span className="text-slate-500">VAH</span>
          <span className="text-right font-mono">{fmt(o.volume.vah)}</span>
          <span className="text-slate-500">VAL</span>
          <span className="text-right font-mono">{fmt(o.volume.val)}</span>
          <span className="text-slate-500">Session VWAP</span>
          <span className="text-right font-mono">{fmt(o.volume.vwap)}</span>
          <span className="text-slate-500">VWAP ±1σ</span>
          <span className="text-right font-mono">
            {fmt(o.volume.bands.vwapMinus1)} / {fmt(o.volume.bands.vwapPlus1)}
          </span>
          <span className="text-slate-500">Session volume</span>
          <span className="text-right font-mono">{fmt(o.volume.totalVolume, 0)}</span>
          <span className="text-slate-500">Relative volume</span>
          <span className="text-right font-mono">{fmt(o.volume.relativeVolume, 2)}</span>
        </div>
        <p className="mt-2 text-[11px] text-slate-400">HVN: {o.volume.hvn.map((v) => fmt(v)).join(", ") || "—"}</p>
        <p className="text-[11px] text-slate-400">LVN: {o.volume.lvn.map((v) => fmt(v)).join(", ") || "—"}</p>
        {o.instrument.isIndex ? <div className="mt-2 rounded border border-slate-800 p-2 text-[10px] text-slate-400"><div className="flex justify-between"><span>Timestamp-mapped validation</span><span className={o.volume.mappingValidation.quality === "high" ? "text-emerald-300" : o.volume.mappingValidation.quality === "degraded" ? "text-amber-300" : "text-rose-300"}>{o.volume.mappingValidation.quality.toUpperCase()}</span></div><p className="mt-1">Contract {o.volume.mappingValidation.contractSymbol ?? "—"} · expiry {o.volume.mappingValidation.contractExpiry ?? "—"}</p><p className="mt-1">Matched {o.volume.mappingValidation.matched} · unmatched {o.volume.mappingValidation.unmatched} · median skew {o.volume.mappingValidation.medianSkewMs ?? "—"}ms · max skew {o.volume.mappingValidation.maxSkewMs ?? "—"}ms</p><p className="mt-1">{o.volume.mappingValidation.reason}</p></div> : null}
        <p className="mt-2 text-[10px] text-slate-500">{o.volume.methodology}</p>
      </Panel>

      <Panel title="Index Constituent Alignment" available={false} unavailable={o.heavyweightAlignment.reason}>
        <span />
      </Panel>

      <Panel title="Level Lifecycle & Score History" available={o.levels.length > 0} unavailable="No qualified levels — lifecycle history is empty because no level exists to track.">
        <ul className="space-y-2 text-[11px]">
          {o.levels.map((l) => (
            <li key={l.id} className="rounded border border-slate-800 p-2">
              <div className="flex items-center justify-between">
                <span className={kindColor(l.kind)}>
                  {ORIGIN_LABEL[l.originType] ?? l.originType} · {fmt(l.anchor)} · {l.timeframe}
                </span>
                <span className="text-slate-400">{LIFECYCLE_LABEL[l.state.lifecycle] ?? l.state.lifecycle}</span>
              </div>
              <p className="mt-1 font-mono text-[10px] text-slate-400">
                score path: {l.history.slice(-8).map((h) => fmt(h.score, 0)).join(" → ") || "—"}
              </p>
              <p className="text-[10px] text-slate-500">
                origin {istTimeOf(l.originTime)} · confluence {l.confluence.join(", ") || "none"}
              </p>
            </li>
          ))}
        </ul>
      </Panel>

      <Panel title="Data Quality & Confidence" available>
        <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-slate-300">
          <span className="text-slate-500">Overall coverage</span>
          <span className="text-right font-mono">{fmt(o.dataQuality.overallCoverage, 1)}%</span>
          <span className="text-slate-500">Price action</span>
          <span className="text-right font-mono">{fmt(o.dataQuality.priceActionQuality.coverage, 1)}%</span>
          <span className="text-slate-500">Options</span>
          <span className="text-right font-mono">{fmt(o.dataQuality.optionsQuality.coverage, 1)}%</span>
          <span className="text-slate-500">Futures</span>
          <span className="text-right font-mono">{fmt(o.dataQuality.futuresQuality.coverage, 1)}%</span>
          <span className="text-slate-500">Basis mapping</span>
          <span className="text-right font-mono">{fmt(o.dataQuality.mappingQuality.coverage, 1)}%</span>
        </div>
        <ul className="mt-2 space-y-1 text-[10px]">
          {o.dataQuality.checks.map((c) => (
            <li key={c.name} className="flex gap-2">
              <span
                className={
                  c.status === "pass" ? "text-emerald-400" : c.status === "warn" ? "text-amber-400" : "text-rose-400"
                }
              >
                ●
              </span>
              <span className="text-slate-300">{c.name}</span>
              <span className="text-slate-500">{c.detail}</span>
            </li>
          ))}
        </ul>
        <p className="mt-2 text-[10px] text-slate-500">
          Confidence describes evidence completeness and reliability. It is not a probability of rejection and the strength score is never a probability.
        </p>
      </Panel>
    </div>
  );
}

export function LimitationsPanel({ output }: { output: EngineOutput }) {
  if (output.limitations.length === 0) return null;
  return (
    <section className="rounded-lg border border-amber-900/60 bg-amber-950/10 p-3">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-widest text-amber-200">Disclosed limitations</h3>
      <ul className="space-y-1 text-[11px] text-amber-100/80">
        {output.limitations.map((l, i) => (
          <li key={`${l.code}-${i}`}>
            <span className="font-mono text-amber-300">{l.code}</span> — {l.detail}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function DerivativesDecisionPanel({ output }: { output: EngineOutput }) {
  const f = output.futuresIntelligence;
  const trade = output.tradeCandidate;
  const actionLabel: Record<string,string> = {
    call_buying_candidate:"CE buying",call_writing_candidate:"CE writing",call_short_covering_candidate:"CE short covering",call_long_unwinding_candidate:"CE long unwinding",
    put_buying_candidate:"PE buying",put_writing_candidate:"PE writing",put_short_covering_candidate:"PE short covering",put_long_unwinding_candidate:"PE long unwinding",insufficient_evidence:"Insufficient evidence"
  };
  return <div className="grid gap-3 xl:grid-cols-2">
    <Panel title="Futures Positioning Intelligence" available={f.position!=="insufficient_evidence"} unavailable="Synchronized futures price and OI observations over a valid rolling window are required.">
      <div className="grid grid-cols-2 gap-2 text-xs">
        <div className="rounded bg-slate-900 p-2"><p className="text-slate-500">Classification</p><p className="mt-1 font-semibold text-sky-200">{f.position.replaceAll("_"," ")}</p></div>
        <div className="rounded bg-slate-900 p-2"><p className="text-slate-500">Evidence score</p><p className="mt-1 font-mono text-lg">{fmt(f.score)}/100</p></div>
        <div><span className="text-slate-500">Price change</span><p className="font-mono">{fmt(f.priceChangePct)}%</p></div>
        <div><span className="text-slate-500">OI change</span><p className="font-mono">{fmt(f.oiChange,0)} ({fmt(f.oiChangePct)}%)</p></div>
        <div><span className="text-slate-500">Coverage</span><p className="font-mono">{f.coverage}%</p></div>
      </div>
      <ul className="mt-2 space-y-1 text-[10px] text-slate-400">{f.evidence.map(x=><li key={x}>· {x}</li>)}</ul>
    </Panel>
    <Panel title="CE / PE Buying · Writing · Unwinding" available={output.optionIntelligence.fiveMinute.length>0} unavailable="Repeated timestamped option-chain snapshots are required. A single snapshot cannot establish OI change or positioning.">
      <div className="mb-2 flex flex-wrap gap-2 text-[10px]"><span className="rounded bg-slate-900 px-2 py-1">5m rolling: {output.optionIntelligence.fiveMinute.length} legs</span><span className="rounded bg-slate-900 px-2 py-1">15m rolling: {output.optionIntelligence.fifteenMinute.length} legs</span></div>
      <div className="max-h-64 overflow-auto"><table className="w-full text-left text-[10px]"><thead className="sticky top-0 bg-slate-900 text-slate-500"><tr><th className="p-1">Strike</th><th className="p-1">Type</th><th className="p-1">Action</th><th className="p-1 text-right">ΔOI</th><th className="p-1 text-right">ΔPrem %</th><th className="p-1 text-right">Score</th></tr></thead><tbody>{output.optionIntelligence.fiveMinute.map((x,i)=><tr key={`${x.strike}-${x.optionType}-${i}`} className="border-t border-slate-800"><td className="p-1 font-mono">{fmt(x.strike,0)}</td><td className="p-1">{x.optionType}</td><td className="p-1 text-slate-200">{actionLabel[x.action]}</td><td className="p-1 text-right font-mono">{fmt(x.oiChange,0)}</td><td className="p-1 text-right font-mono">{fmt(x.premiumChangePct)}%</td><td className="p-1 text-right font-mono">{fmt(x.confidence)}</td></tr>)}</tbody></table></div>
      <p className="mt-2 text-[10px] text-slate-500">{output.optionIntelligence.methodology}</p>
    </Panel>
    <Panel title="Market Depth / Order Book" available={output.marketDepth.status==="available"} unavailable="The quote snapshot did not contain bid/ask depth levels.">
      <div className="mb-2 grid grid-cols-3 gap-2 text-[10px]"><div><p className="text-slate-500">Source</p><p>{output.marketDepth.source}</p></div><div><p className="text-slate-500">Spread</p><p className="font-mono">{fmt(output.marketDepth.spread)}</p></div><div><p className="text-slate-500">Depth imbalance</p><p className="font-mono">{fmt(output.marketDepth.imbalance,3)}</p></div></div>
      <div className="grid grid-cols-2 gap-2"><div><p className="mb-1 text-[10px] uppercase text-emerald-300">Bid depth</p>{output.marketDepth.bid.slice(0,5).map((x,i)=><div key={i} className="flex justify-between border-t border-slate-800 py-1 text-[10px] font-mono"><span>{fmt(x.price)}</span><span>{fmt(x.quantity,0)}</span></div>)}</div><div><p className="mb-1 text-[10px] uppercase text-rose-300">Ask depth</p>{output.marketDepth.ask.slice(0,5).map((x,i)=><div key={i} className="flex justify-between border-t border-slate-800 py-1 text-[10px] font-mono"><span>{fmt(x.price)}</span><span>{fmt(x.quantity,0)}</span></div>)}</div></div>
      <p className="mt-2 text-[10px] text-slate-500">Resting displayed liquidity only; this is not executed buyer/seller volume or true CVD.</p>
    </Panel>
    <Panel title="Strike Intelligence Score" available={output.optionIntelligence.strikeScores.length>0} unavailable="No valid rolling strike observations yet.">
      <div className="max-h-52 overflow-auto"><table className="w-full text-left text-[10px]"><thead className="sticky top-0 bg-slate-900 text-slate-500"><tr><th className="p-1">Strike</th><th className="p-1">Type</th><th className="p-1">Bias</th><th className="p-1 text-right">OI ratio</th><th className="p-1 text-right">PCR</th><th className="p-1 text-right">Score</th><th className="p-1 text-right">Coverage</th></tr></thead><tbody>{output.optionIntelligence.strikeScores.map((x,i)=><tr key={`${x.strike}-${x.optionType}-${i}`} className="border-t border-slate-800"><td className="p-1 font-mono">{fmt(x.strike,0)}</td><td className="p-1">{x.optionType}</td><td className="p-1">{x.directional}</td><td className="p-1 text-right font-mono">{fmt(x.oiRatio,3)}</td><td className="p-1 text-right font-mono">{fmt(x.pcr,3)}</td><td className="p-1 text-right font-mono">{fmt(x.score)}</td><td className="p-1 text-right font-mono">{x.coverage}%</td></tr>)}</tbody></table></div>
    </Panel>
    <Panel title="Trade Finder — Selected Instrument" available={Boolean(trade)} unavailable="No qualified candidate. The engine requires sufficient synchronized evidence, volatility reference and a structural invalidation level.">
      {trade ? <><div className="flex items-center justify-between"><span className={`text-sm font-bold ${trade.direction==="bullish"?"text-emerald-300":"text-rose-300"}`}>{trade.direction.toUpperCase()} · {trade.symbol}</span><span className="font-mono text-lg">{fmt(trade.score)}/100</span></div><div className="mt-2 grid grid-cols-2 gap-2 text-[11px]"><span className="text-slate-500">Entry reference</span><span className="text-right font-mono">{fmt(trade.entryReference)}</span><span className="text-slate-500">Invalidation</span><span className="text-right font-mono">{fmt(trade.invalidation)}</span><span className="text-slate-500">Target 1 / 2</span><span className="text-right font-mono">{fmt(trade.target1)} / {fmt(trade.target2)}</span><span className="text-slate-500">Risk/reward</span><span className="text-right font-mono">{fmt(trade.riskReward)}</span><span className="text-slate-500">Evidence coverage</span><span className="text-right font-mono">{fmt(trade.coverage)}%</span></div><ul className="mt-2 space-y-1 text-[10px] text-emerald-200/80">{trade.reasons.map(x=><li key={x}>+ {x}</li>)}</ul><ul className="mt-2 space-y-1 text-[10px] text-amber-200/80">{trade.warnings.map(x=><li key={x}>! {x}</li>)}</ul><p className="mt-2 text-[10px] text-slate-500">Research candidate only; not an execution instruction or probability of profit.</p></> : null}
    </Panel>
  </div>;
}
