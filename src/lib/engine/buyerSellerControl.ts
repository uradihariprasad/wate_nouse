import type { OiSnapshot } from "@/lib/engine/derivatives";
import type { QuoteObservation } from "@/lib/engine/store";

export type ControlScenario = "buyer_domination" | "buyer_weakening" | "buyer_retest_defence" | "seller_domination" | "seller_weakening" | "seller_retest_defence" | "consolidation";
export type ControlEvent = "early_bearish_warning" | "early_bullish_warning" | "buyer_takeover_candidate" | "seller_takeover_candidate" | "buyer_defended_retest" | "seller_defended_retest" | "none";
export type BuyerSellerControl = {
  buyer:number|null;seller:number|null;control:number|null;scenario:ControlScenario;event:ControlEvent;
  regime:"buyers"|"sellers"|"balanced";coverage:number;evidence:string[];methodology:string;updatedAt:string;
};
type Pillar={weight:number;buyer:number;seller:number;label:string};
const clamp=(n:number)=>Math.max(0,Math.min(100,n));
const pctMove=(a:number|null,b:number|null)=>a!==null&&b!==null&&a>0?((b-a)/a)*100:null;
const scoreMove=(n:number|null,scale=0.3)=>n===null?null:clamp(50+n/scale*50);

/** Independent normalized pressure lines; no aggressor-side trade feed is fabricated. */
export function buildBuyerSellerControl(args:{spot:QuoteObservation[];futures:QuoteObservation[];oi:OiSnapshot[];previous?:BuyerSellerControl|null;now?:number}):BuyerSellerControl{
 const evidence:string[]=[];const pillars:Pillar[]=[];
 const sorted=<T extends {capturedAt:number}>(xs:T[])=>[...xs].sort((a,b)=>a.capturedAt-b.capturedAt);
 const spot=sorted(args.spot),futures=sorted(args.futures);
 const spotMove=spot.length>=2?pctMove(spot[Math.max(0,spot.length-4)].quote.ltp,spot.at(-1)!.quote.ltp):null;
 const futMove=futures.length>=2?pctMove(futures[Math.max(0,futures.length-4)].quote.ltp,futures.at(-1)!.quote.ltp):null;
 const futOiDelta=futures.length>=2&&futures.at(-1)!.quote.oi!==null&&futures[Math.max(0,futures.length-4)].quote.oi!==null
  ?(futures.at(-1)!.quote.oi as number)-(futures[Math.max(0,futures.length-4)].quote.oi as number):null;
 if(futMove!==null){
  const raw=scoreMove(futMove,0.22)??50;
  const buildup=futOiDelta===null?1:futOiDelta>0?1.18:futOiDelta<0?0.82:1;
  const buyer=clamp(50+(raw-50)*buildup),seller=clamp(50+(50-raw)*buildup);
  pillars.push({weight:30,buyer,seller,label:"Futures price + OI"});
  evidence.push(`Futures move ${futMove>=0?"+":""}${futMove.toFixed(3)}%; futures OI change ${futOiDelta??"unavailable"}`);
 }
 // Option premium response is evaluated separately for CE and PE; OI increase amplifies the observed side, not trader identity.
 const grouped=new Map<string,OiSnapshot[]>();
 for(const x of sorted(args.oi.filter(x=>x.ltp!==null&&x.oi!==null))){const k=`${x.strike}|${x.optionType}`;const a=grouped.get(k)??[];a.push(x);grouped.set(k,a);}
 let optionBuyer=0,optionSeller=0,optionN=0;
 for(const [key,series] of grouped){if(series.length<2)continue;const first=series[Math.max(0,series.length-4)],last=series.at(-1)!;const move=pctMove(first.ltp,last.ltp);if(move===null)continue;
  const oiDelta=(last.oi??0)-(first.oi??0), premium=scoreMove(move,0.5)??50;
  const isCall=key.endsWith("|CE");const buyerRaw=isCall?premium:100-premium;const sellerRaw=isCall?100-premium:premium;
  const activity=oiDelta>0?1.12:oiDelta<0?0.88:1;
  optionBuyer+=clamp(50+(buyerRaw-50)*activity);optionSeller+=clamp(50+(sellerRaw-50)*activity);optionN++;
 }
 if(optionN){pillars.push({weight:25,buyer:optionBuyer/optionN,seller:optionSeller/optionN,label:"Options premium/OI"});evidence.push(`Options premium/OI from ${optionN} timestamped strike-side series; not proof of buyer/writer identity`);}
 if(spotMove!==null||futMove!==null){const moves=[spotMove,futMove].filter((x):x is number=>x!==null);const avg=moves.reduce((a,b)=>a+b,0)/moves.length;const b=scoreMove(avg,0.2)??50;const s=100-b;pillars.push({weight:15,buyer:b,seller:s,label:"Spot/futures momentum"});evidence.push(`Spot/futures momentum ${moves.map(x=>`${x.toFixed(3)}%`).join(" / ")}`);}
 const q=spot.at(-1)?.quote;
 if(q&&q.totalBidQty!==null&&q.totalAskQty!==null&&q.totalBidQty+q.totalAskQty>0){const b=q.totalBidQty/(q.totalBidQty+q.totalAskQty)*100;const s=100-b;pillars.push({weight:10,buyer:b,seller:s,label:"Displayed bid/ask depth"});evidence.push("Displayed depth is a liquidity snapshot, not executed buying/selling");}
 const totalWeight=pillars.reduce((a,p)=>a+p.weight,0);const coverage=Math.round(totalWeight/80*100);
 if(!pillars.length)return{buyer:null,seller:null,control:null,scenario:"consolidation",event:"none",regime:"balanced",coverage:0,evidence:["No valid spot, futures, options or depth observations"],methodology:"Insufficient evidence; oscillator values are withheld rather than fabricated.",updatedAt:new Date(args.now??Date.now()).toISOString()};
 const buyer=clamp(pillars.reduce((a,p)=>a+p.buyer*p.weight,0)/totalWeight);
 const seller=clamp(pillars.reduce((a,p)=>a+p.seller*p.weight,0)/totalWeight);
 const regime:BuyerSellerControl["regime"]=buyer-seller>=8?"buyers":seller-buyer>=8?"sellers":"balanced";
 // Adaptive line blends opposing pressure and the current controller's loss of strength.
 const buyerWeakening=Math.max(0,(args.previous?.buyer??buyer)-buyer);
 const sellerWeakening=Math.max(0,(args.previous?.seller??seller)-seller);
 const control=regime==="buyers"?clamp(buyer+(seller-buyer)*0.15+buyerWeakening*1.5):regime==="sellers"?clamp(seller+(buyer-seller)*0.15-sellerWeakening*1.5):clamp((buyer+seller)/2);
 let scenario:ControlScenario=regime==="buyers"?(buyer>=68?"buyer_domination":"buyer_weakening"):regime==="sellers"?(seller>=68?"seller_domination":"seller_weakening"):"consolidation";
 let event:ControlEvent="none";const prev=args.previous;
 if(prev?.regime==="buyers"&&prev.control!==null&&prev.buyer!==null&&prev.control<=prev.buyer&&control>buyer)event="early_bearish_warning";
 else if(prev?.regime==="sellers"&&prev.control!==null&&prev.seller!==null&&prev.control>=prev.seller&&control<seller)event="early_bullish_warning";
 else if(prev?.regime!=="sellers"&&regime==="sellers")event="seller_takeover_candidate";
 else if(prev?.regime!=="buyers"&&regime==="buyers")event="buyer_takeover_candidate";
 else if(prev?.event==="early_bearish_warning"&&regime==="buyers"&&buyer>(prev.buyer??100)&&control<(prev.control??0)){event="buyer_defended_retest";scenario="buyer_retest_defence";}
 else if(prev?.event==="early_bullish_warning"&&regime==="sellers"&&seller>(prev.seller??100)&&control>(prev.control??100)){event="seller_defended_retest";scenario="seller_retest_defence";}
 else if(prev?.event==="early_bearish_warning"&&regime==="buyers")event="early_bearish_warning";
 else if(prev?.event==="early_bullish_warning"&&regime==="sellers")event="early_bullish_warning";
 return{buyer:Math.round(buyer*10)/10,seller:Math.round(seller*10)/10,control:Math.round(control*10)/10,scenario,event,regime,coverage,evidence:[...evidence,`Observed pillars: ${pillars.map(p=>p.label).join(", ")}`,"Displayed bid/ask depth is resting liquidity, not executed flow.","True CVD/footprint is unavailable without aggressor-side trade classification."],methodology:"Independent buyer and seller evidence scores: futures price/OI 30%, options premium/OI 25%, spot/futures momentum 15%, displayed depth 10%. Missing pillars are excluded and observed weights re-normalized. Adaptive yellow line follows the active controller, incorporates the opposing line, and accelerates against the controller when its strength falls; it can warn before the green/red takeover crossover. Thresholds are provisional and require historical calibration.",updatedAt:new Date(args.now??Date.now()).toISOString()};
}
