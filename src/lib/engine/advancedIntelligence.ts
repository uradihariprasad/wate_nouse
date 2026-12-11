const clamp=(v:number,lo:number,hi:number)=>Math.min(hi,Math.max(lo,v));
const round=(v:number|null|undefined,dp=2):number|null=>v===null||v===undefined||!Number.isFinite(v)?null:Number(v.toFixed(dp));
import type { OiSnapshot } from "@/lib/engine/derivatives";

export type DerivativeAction = "call_buying_candidate" | "call_writing_candidate" | "call_short_covering_candidate" | "call_long_unwinding_candidate" | "put_buying_candidate" | "put_writing_candidate" | "put_short_covering_candidate" | "put_long_unwinding_candidate" | "insufficient_evidence";
export type StrikeIntelligence = {
  strike:number; optionType:"CE"|"PE"; action:DerivativeAction; oi:number|null; oiChange:number|null; oiChangePct:number|null;
  premiumChange:number|null; premiumChangePct:number|null; volume:number|null; iv:number|null;
  confidence:number|null; coverage:number; evidence:string[];
};
export type FuturesPosition = "long_buildup_candidate"|"short_buildup_candidate"|"short_covering_candidate"|"long_unwinding_candidate"|"neutral"|"insufficient_evidence";
export type FuturesIntelligence = {position:FuturesPosition;priceChangePct:number|null;oiChange:number|null;oiChangePct:number|null;score:number|null;coverage:number;evidence:string[]};
export type TradeCandidate = {symbol:string;direction:"bullish"|"bearish";score:number;coverage:number;entryReference:number;invalidation:number|null;target1:number|null;target2:number|null;riskReward:number|null;reasons:string[];warnings:string[]};

const valid=(n:number|null|undefined):n is number=>typeof n==="number"&&Number.isFinite(n);
const pct=(a:number|null,b:number|null)=>valid(a)&&valid(b)&&a!==0?((b-a)/Math.abs(a))*100:null;
const actionFor=(type:"CE"|"PE",premium:number|null,oi:number|null):DerivativeAction=>{
 if(premium===null||oi===null)return "insufficient_evidence";
 if(type==="CE") return premium>0&&oi>0?"call_buying_candidate":premium<0&&oi>0?"call_writing_candidate":premium>0&&oi<0?"call_short_covering_candidate":premium<0&&oi<0?"call_long_unwinding_candidate":"insufficient_evidence";
 return premium>0&&oi>0?"put_buying_candidate":premium<0&&oi>0?"put_writing_candidate":premium>0&&oi<0?"put_short_covering_candidate":premium<0&&oi<0?"put_long_unwinding_candidate":"insufficient_evidence";
};

/** Timestamped option snapshots are compared to the nearest valid observation at least windowMs old. */
export function classifyOptionPositions(snapshots:OiSnapshot[],windowMs=5*60_000):StrikeIntelligence[]{
 const groups=new Map<string,OiSnapshot[]>();
 for(const s of snapshots){const k=`${s.strike}|${s.optionType}`;const a=groups.get(k)??[];a.push(s);groups.set(k,a);}
 const out:StrikeIntelligence[]=[];
 for(const seriesRaw of groups.values()){
  const series=seriesRaw.filter(s=>valid(s.oi)&&valid(s.ltp)).sort((a,b)=>a.capturedAt-b.capturedAt);if(series.length<2)continue;
  const last=series[series.length-1];let base:OiSnapshot|null=null;
  for(let i=series.length-2;i>=0;i--){if(last.capturedAt-series[i].capturedAt>=windowMs){base=series[i];break;}}
  if(!base||!valid(base.oi)||!valid(base.ltp))continue;
  const oiChange=(last.oi as number)-(base.oi as number),premiumChange=(last.ltp as number)-(base.ltp as number);
  const oiPct=pct(base.oi,last.oi),premiumPct=pct(base.ltp,last.ltp);
  const action=actionFor(last.optionType,premiumChange,oiChange);
  const evidence=[`OI ${oiChange>=0?"increased":"decreased"} by ${oiChange}`,`Premium ${premiumChange>=0?"increased":"decreased"} by ${round(premiumChange,2)}`,`Window ${Math.round(windowMs/60000)}m`,"Classification is a positioning candidate, not verified participant identity"];
  let coverage=60,confidence:number|null=null;
  if(valid(last.volume)){coverage+=10;evidence.push(`Latest reported volume ${last.volume}`);} if(valid(last.iv)){coverage+=10;evidence.push(`IV ${last.iv}`);} if(valid(last.delta)){coverage+=10;evidence.push(`Delta ${last.delta}`);} if(valid(last.bidPrice)&&valid(last.askPrice)&&last.askPrice>=last.bidPrice){coverage+=10;evidence.push(`Bid/ask spread ${round(last.askPrice-last.bidPrice,2)}`);}
  if(action!=="insufficient_evidence")confidence=round(clamp(50+Math.min(25,Math.abs(oiPct??0)*2)+Math.min(25,Math.abs(premiumPct??0)*2),0,100),1);
  out.push({strike:last.strike,optionType:last.optionType,action,oi:last.oi,oiChange,oiChangePct:round(oiPct,2),premiumChange:round(premiumChange,2),premiumChangePct:round(premiumPct,2),volume:last.volume,iv:last.iv,confidence,coverage,evidence});
 }
 return out.sort((a,b)=>a.strike-b.strike||(a.optionType=== "CE"?-1:1));
}

export function classifyFuturesPosition(priceChangePct:number|null,oiChange:number|null,previousOi:number|null,volumeConfirmed:boolean):FuturesIntelligence{
 if(!valid(priceChangePct)||!valid(oiChange))return{position:"insufficient_evidence",priceChangePct,oiChange,oiChangePct:null,score:null,coverage:0,evidence:["Synchronized futures price and OI change are required"]};
 const position:FuturesPosition=priceChangePct>0&&oiChange>0?"long_buildup_candidate":priceChangePct<0&&oiChange>0?"short_buildup_candidate":priceChangePct>0&&oiChange<0?"short_covering_candidate":priceChangePct<0&&oiChange<0?"long_unwinding_candidate":"neutral";
 const oiChangePct=valid(previousOi)&&previousOi>0?oiChange/previousOi*100:null;
 const magnitude=clamp(Math.abs(priceChangePct)/0.5*50+Math.abs(oiChangePct??0)/2,0,100);
 const score=position==="neutral"?50:round(clamp(50+magnitude/2,0,100),1);
 return{position,priceChangePct,oiChange,oiChangePct:round(oiChangePct,2),score,coverage:oiChangePct===null?70:volumeConfirmed?100:85,evidence:[`Price change ${round(priceChangePct,3)}%`,`OI change ${oiChange}`,`OI change % ${round(oiChangePct,2)??"unavailable"}`,`Volume confirmation ${volumeConfirmed?"present":"not available"}`,"Positioning classification is not proof of trader identity"]};
}

export function computeStrikeScores(rows:StrikeIntelligence[],underlyingDirection:"bullish"|"bearish"|"neutral"){
 const byStrike=new Map<number,StrikeIntelligence[]>();for(const r of rows){const a=byStrike.get(r.strike)??[];a.push(r);byStrike.set(r.strike,a);}
 return rows.map(r=>{
  const pair=byStrike.get(r.strike)??[];const ce=pair.find(x=>x.optionType==="CE")?.oi??null;const pe=pair.find(x=>x.optionType==="PE")?.oi??null;
  const total=valid(ce)&&valid(pe)?ce+pe:null;const oiRatio=total&&total>0?(r.optionType==="CE"?(ce as number)/total:(pe as number)/total):null;const pcr=valid(ce)&&valid(pe)&&ce>0?pe/ce:null;
  const directional=(r.action.includes("call_buying")||r.action.includes("put_writing")||r.action.includes("call_short_covering"))?"bullish":(r.action.includes("put_buying")||r.action.includes("call_writing")||r.action.includes("put_short_covering"))?"bearish":"neutral";
  const oiRatioPoints=oiRatio===null?0:oiRatio*30;
  const oiChangePoints=r.action==="insufficient_evidence"?0:clamp(Math.abs(r.oiChangePct??0)/10,0,1)*35;
  const pcrFavor= pcr===null?null:directional==="bullish"?clamp(pcr/1.5,0,1):directional==="bearish"?clamp((1/Math.max(pcr,0.0001))/1.5,0,1):0.5;
  const pcrPoints=pcrFavor===null?0:pcrFavor*15;
  const crossPoints=directional==="neutral"||underlyingDirection==="neutral"?10:directional===underlyingDirection?20:0;
  const score=round(oiRatioPoints+oiChangePoints+pcrPoints+crossPoints,1)??0;
  return{...r,directional,oiRatio:round(oiRatio,3),pcr:round(pcr,3),score,scoreBreakdown:{oiRatio:round(oiRatioPoints,1),changeOi:round(oiChangePoints,1),pcr:round(pcrPoints,1),crossCheck:crossPoints}};
 });
}

export function buildTradeCandidate(args:{symbol:string;price:number|null;atr:number|null;direction:"bullish"|"bearish";futures:FuturesIntelligence;buyer:number|null;seller:number|null;support:number|null;resistance:number|null;optionRows:StrikeIntelligence[];volumeConfirmed:boolean}):TradeCandidate|null{
 if(!valid(args.price)||args.price<=0||!valid(args.atr)||args.atr<=0)return null;
 const reasons:string[]=[],warnings:string[]=[];let score=0,weight=0;
 const add=(name:string,value:number|null,w:number)=>{if(value===null)return;score+=value*w;weight+=w;reasons.push(`${name}: ${round(value,1)}/100`);};
 const futBull=["long_buildup_candidate","short_covering_candidate"].includes(args.futures.position);const futBear=["short_buildup_candidate","long_unwinding_candidate"].includes(args.futures.position);
 add("Futures",args.futures.score!==null?(args.direction==="bullish"?(futBull?args.futures.score:100-args.futures.score):(futBear?args.futures.score:100-args.futures.score)):null,0.25);
 add("Buyer/Seller control",args.buyer!==null&&args.seller!==null?(args.direction==="bullish"?args.buyer:args.seller):null,0.25);
 const opt=args.optionRows.filter(x=>args.direction==="bullish"?["call_buying_candidate","put_writing_candidate","call_short_covering_candidate"].includes(x.action):["put_buying_candidate","call_writing_candidate","put_short_covering_candidate"].includes(x.action));
 add("Options positioning",opt.length?opt.reduce((s,x)=>s+(x.confidence??0),0)/opt.length:null,0.25);
 add("Volume confirmation",args.volumeConfirmed?80:null,0.1);
 const structural=args.direction==="bullish"?(args.resistance!==null?60:35):(args.support!==null?60:35);add("Structural context",structural,0.15);
 if(weight===0)return null;const finalScore=round(score/weight,1) ?? 0;if(weight<0.65)warnings.push("Evidence coverage is too low for a qualified trade candidate");if(!opt.length)warnings.push("No matching CE/PE positioning candidate");
 const entry=args.price, invalidation=args.direction==="bullish"?args.support:args.resistance;
 const risk=invalidation===null?null:Math.abs(entry-invalidation);const target1=args.direction==="bullish"?entry+args.atr*1.5:entry-args.atr*1.5;const target2=args.direction==="bullish"?entry+args.atr*2.5:entry-args.atr*2.5;const reward=invalidation===null?null:Math.abs(target1-entry);const rr=risk&&reward?reward/risk:null;
 if(invalidation===null)warnings.push("Structural invalidation level unavailable; trade candidate withheld");if(!args.volumeConfirmed)warnings.push("Volume confirmation unavailable");
 if(finalScore<60||weight<0.65||invalidation===null||risk===null||risk===0||rr===null||opt.length===0||args.futures.position==="insufficient_evidence"||args.buyer===null||args.seller===null)return null;
 return{symbol:args.symbol,direction:args.direction,score:finalScore,coverage:round(weight*100,1) ?? 0,entryReference:entry,invalidation,target1:round(target1,2),target2:round(target2,2),riskReward:round(rr,2),reasons,warnings};
}

export function depthImbalance(bidQty:number|null,askQty:number|null):number|null{if(!valid(bidQty)||!valid(askQty)||bidQty+askQty<=0)return null;return round((bidQty-askQty)/(bidQty+askQty),4);}
