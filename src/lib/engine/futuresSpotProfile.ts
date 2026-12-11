import type { Candle } from "@/lib/upstox/marketData";
import { buildVolumeProfile, type VolumeProfile } from "@/lib/engine/analytics";

export type MappedProfileResult = {
  available: boolean; profile: VolumeProfile | null; mappedCandles: Candle[];
  matched: number; unmatched: number; maxSkewMs: number | null; medianSkewMs: number | null;
  basisMin: number | null; basisMax: number | null; quality: "high" | "degraded" | "unavailable";
  reason: string; methodology: string;
};
const median = (a:number[]) => { if(!a.length)return null; const s=[...a].sort((x,y)=>x-y); const m=Math.floor(s.length/2); return s.length%2?s[m]:(s[m-1]+s[m])/2; };

/** Timestamp-wise futures-to-spot mapping. Never shifts a completed futures profile by one static basis. */
export function buildTimestampMappedSpotProfile(args:{futures:Candle[];spot:Candle[];sessionDate:string|null;maxSkewMs?:number;minMatches?:number}):MappedProfileResult {
  const maxSkew=args.maxSkewMs??60_000, minMatches=args.minMatches??10;
  const spotByTime=[...args.spot].sort((a,b)=>a.time-b.time);
  const mapped:Candle[]=[], skews:number[]=[], bases:number[]=[]; let unmatched=0;
  for(const f of [...args.futures].sort((a,b)=>a.time-b.time)){
    let lo=0,hi=spotByTime.length-1;
    while(lo<=hi){const mid=(lo+hi)>>1;if(spotByTime[mid].time<f.time)lo=mid+1;else hi=mid-1;}
    const candidates=[spotByTime[hi],spotByTime[lo]].filter(Boolean) as Candle[];
    let nearest:Candle|null=null, distance=Number.POSITIVE_INFINITY;
    for(const candidate of candidates){const d=Math.abs(candidate.time-f.time);if(d<distance){distance=d;nearest=candidate;}}
    if(!nearest || distance>maxSkew || nearest.close<=0){unmatched++;continue;}
    const basis=f.close-nearest.close; bases.push(basis); skews.push(distance);
    mapped.push({time:f.time,open:f.open-basis,high:f.high-basis,low:f.low-basis,close:f.close-basis,volume:f.volume,openInterest:f.openInterest});
  }
  const ratio=args.futures.length?mapped.length/args.futures.length:0;
  const medianSkew=median(skews), maxObserved=skews.length?Math.max(...skews):null;
  const basisMin=bases.length?Math.min(...bases):null, basisMax=bases.length?Math.max(...bases):null;
  const quality= mapped.length>=minMatches && ratio>=0.8 && (medianSkew??Infinity)<=30_000 ? "high" : mapped.length>=minMatches && ratio>=0.5 ? "degraded" : "unavailable";
  const profile=quality!=="unavailable"?buildVolumeProfile(mapped,args.sessionDate):null;
  const available=Boolean(profile);
  const reason=available?`${mapped.length}/${args.futures.length} futures candles matched to spot candles; median skew ${medianSkew}ms, max ${maxObserved}ms`:`Mapped profile disabled: only ${mapped.length}/${args.futures.length} synchronized candle pairs; at least ${minMatches} matches and 50% coverage required`;
  return {available,profile,mappedCandles:mapped,matched:mapped.length,unmatched,maxSkewMs:maxObserved,medianSkewMs:medianSkew,basisMin,basisMax,quality,reason,
    methodology:"Each futures candle is mapped independently using FuturesClose(t) − SpotClose(t); the same timestamp-specific basis is subtracted from that candle's OHLC before rebuilding the spot-scale profile. OHLCV volume is spread across each candle range, so the resulting volume-at-price remains an estimate, not trade-level VAP."};
}
