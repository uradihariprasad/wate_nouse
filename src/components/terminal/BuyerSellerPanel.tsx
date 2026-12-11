"use client";
import type { EngineOutput } from "./types";

export function BuyerSellerPanel({output}:{output:EngineOutput}) {
  const c=output.buyerSellerControl;
  const points=(key:"buyer"|"seller"|"control")=>c.history.map((p,i)=>`${c.history.length<2?0:i/(c.history.length-1)*100},${100-p[key]}`).join(" ");
  const label:Record<string,string>={buyer_domination:"Buyer domination",buyer_weakening:"Buyer weakening",buyer_retest_defence:"Buyer retest / defence",seller_domination:"Seller domination",seller_weakening:"Seller weakening",seller_retest_defence:"Seller retest / defence",consolidation:"Consolidation / no clear control"};
  const event:Record<string,string>={early_bearish_warning:"Early bearish warning · buyer control weakening",early_bullish_warning:"Early bullish warning · seller control weakening",buyer_takeover_candidate:"Buyer takeover candidate",seller_takeover_candidate:"Seller takeover candidate",buyer_defended_retest:"Buyer defended retest",seller_defended_retest:"Seller defended retest",none:"No new control event"};
  return <section className="rounded-lg border border-slate-800 bg-[#0a0f1a] p-3">
    <div className="flex flex-wrap items-center justify-between gap-2"><div><h3 className="text-xs font-semibold uppercase tracking-widest text-slate-200">Buyer–Seller Control Oscillator</h3><p className="mt-1 text-[10px] text-slate-500">10-second updates · normalized evidence, not a probability forecast</p></div><span className="rounded border border-slate-700 px-2 py-1 text-[10px] text-slate-300">Coverage {c.coverage}%</span></div>
    <div className="mt-3 grid grid-cols-3 gap-2 text-center">
      <div className="rounded bg-emerald-950/30 p-2"><div className="text-[10px] text-emerald-300">Buyer strength</div><div className="font-mono text-xl text-emerald-300">{c.buyer===null?"—":c.buyer.toFixed(1)}</div></div>
      <div className="rounded bg-rose-950/30 p-2"><div className="text-[10px] text-rose-300">Seller strength</div><div className="font-mono text-xl text-rose-300">{c.seller===null?"—":c.seller.toFixed(1)}</div></div>
      <div className="rounded bg-amber-950/30 p-2"><div className="text-[10px] text-amber-300">Dynamic control</div><div className="font-mono text-xl text-amber-300">{c.control===null?"—":c.control.toFixed(1)}</div></div>
    </div>
    <div className="mt-3 rounded border border-slate-800 bg-slate-950/70 p-2">
      <div className="mb-1 flex justify-between text-[10px] text-slate-500"><span>100</span><span>Oscillator history · last {c.history.length} observations</span><span>0</span></div>
      <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="h-36 w-full overflow-visible">
        {[0,25,50,75,100].map(y=><line key={y} x1="0" x2="100" y1={y} y2={y} stroke="#253044" strokeWidth=".35" strokeDasharray="1 1"/>)}
        {c.buyer!==null&&<polyline points={points("buyer")} fill="none" stroke="#34d399" strokeWidth="1.3" vectorEffect="non-scaling-stroke"/>}
        {c.seller!==null&&<polyline points={points("seller")} fill="none" stroke="#fb7185" strokeWidth="1.3" vectorEffect="non-scaling-stroke"/>}
        {c.control!==null&&<polyline points={points("control")} fill="none" stroke="#facc15" strokeWidth="1.4" vectorEffect="non-scaling-stroke"/>}
      </svg>
      <div className="mt-1 flex flex-wrap gap-4 text-[10px]"><span className="text-emerald-300">— Buyer</span><span className="text-rose-300">— Seller</span><span className="text-amber-300">— Adaptive control</span></div>
    </div>
    <div className="mt-3 grid gap-2 sm:grid-cols-2"><div className="rounded border border-slate-800 p-2"><div className="text-[10px] text-slate-500">Current scenario</div><div className="mt-1 text-xs font-semibold text-slate-200">{label[c.scenario]??c.scenario}</div><div className="mt-1 text-[10px] text-slate-400">{c.regime.toUpperCase()} control regime</div></div><div className="rounded border border-slate-800 p-2"><div className="text-[10px] text-slate-500">Signal / event</div><div className="mt-1 text-xs font-semibold text-amber-200">{event[c.event]??c.event}</div></div></div>
    <details className="mt-2 text-[10px] text-slate-400"><summary className="cursor-pointer">Evidence and limitations</summary><p className="mt-2">{c.methodology}</p><ul className="mt-1 list-disc space-y-1 pl-4">{c.evidence.map((e,i)=><li key={i}>{e}</li>)}</ul></details>
  </section>;
}
