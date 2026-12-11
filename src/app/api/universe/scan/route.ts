import { getAuthSession, getAccessToken } from "@/lib/session";
import { listTradableInstruments, instrumentMasterStatus } from "@/lib/upstox/instruments";
import { fetchQuotes } from "@/lib/upstox/marketData";
import { rateScheduler } from "@/lib/upstox/client";
import { classifyFuturesPosition } from "@/lib/engine/advancedIntelligence";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Full active NSE F&O universe quote scan; sequential batches protect the broker rate budget. */
export async function GET() {
  if (!(await getAuthSession())) return Response.json({ok:false,error:"Authentication required"},{status:401});
  const token = await getAccessToken();
  if (!token) return Response.json({ok:false,error:"Analytics Token unavailable"},{status:401});
  try {
    const universe = await listTradableInstruments();
    const rows: Array<Record<string,unknown>> = [];
    const batchSize = 100;
    let successfulBatches = 0, failedBatches = 0;
    for (let i=0;i<universe.length;i+=batchSize) {
      const batch = universe.slice(i,i+batchSize);
      try {
        const requestedKeys = batch.flatMap(x=>[x.spotKey,...(x.futuresKey?[x.futuresKey]:[])]);
        const quotes = await fetchQuotes(requestedKeys,token);
        successfulBatches++;
        for (const instrument of batch) {
          const q = quotes[instrument.spotKey];
          if (!q || q.ltp === null) { rows.push({symbol:instrument.symbol,label:instrument.label,ltp:null,changePct:null,volume:null,oi:null,futuresLtp:null,futuresChangePct:null,futuresOi:null,futuresOiChange:null,status:"quote_unavailable"}); continue; }
          const changePct = q.prevClose && q.change !== null ? q.change/q.prevClose*100 : null;
          const fq=instrument.futuresKey?quotes[instrument.futuresKey]:null;
          const futuresChangePct=fq?.prevClose&&fq.change!==null?fq.change/fq.prevClose*100:null;
          const previousFuturesOi=Number(fq?.raw?.previous_oi ?? fq?.raw?.prev_oi);
          const futuresOiChange=fq?.oi!==null && Number.isFinite(previousFuturesOi) ? fq!.oi!-previousFuturesOi : null;
          const futuresPosition = classifyFuturesPosition(futuresChangePct, futuresOiChange, Number.isFinite(previousFuturesOi) ? previousFuturesOi : null, Boolean(fq?.volume));
          const spotMomentum = changePct === null ? null : Math.max(0,Math.min(100,50+changePct/0.5*50));
          const bullishMomentumScore = futuresPosition.position === "insufficient_evidence" || spotMomentum === null ? null : Math.round((spotMomentum*0.45 + (futuresPosition.position === "long_buildup_candidate" || futuresPosition.position === "short_covering_candidate" ? (futuresPosition.score ?? 50) : 100-(futuresPosition.score ?? 50))*0.55)*10)/10;
          const bearishMomentumScore = bullishMomentumScore === null ? null : Math.round((100-bullishMomentumScore)*10)/10;
          rows.push({symbol:instrument.symbol,label:instrument.label,ltp:q.ltp,change:q.change,changePct,volume:q.volume,oi:q.oi,
            futuresSymbol:instrument.futuresSymbol,futuresExpiry:instrument.futuresExpiry,futuresLtp:fq?.ltp??null,futuresChangePct,futuresOi:fq?.oi??null,futuresOiChange,
            futuresPosition:futuresPosition.position,bullishMomentumScore,bearishMomentumScore,momentumDirection:bullishMomentumScore===null?"insufficient_evidence":bullishMomentumScore>=60?"bullish":bullishMomentumScore<=40?"bearish":"neutral",
            bidQty:q.totalBidQty,askQty:q.totalAskQty,hasFutures:instrument.hasFutures,hasOptions:instrument.hasOptions,
            quoteSource:q.source,sourceTimestamp:q.networkTimestamp?.toISOString() ?? null,status:"live"});
        }
      } catch (err) {
        failedBatches++;
        for (const instrument of batch) rows.push({symbol:instrument.symbol,label:instrument.label,ltp:null,changePct:null,volume:null,oi:null,futuresLtp:null,futuresOi:null,futuresOiChange:null,status:"batch_failed",reason:err instanceof Error?err.message:String(err)});
      }
    }
    const live=rows.filter(r=>r.status==="live");
    live.sort((a,b)=>Math.max(Number(b.bullishMomentumScore??0),Number(b.bearishMomentumScore??0))-Math.max(Number(a.bullishMomentumScore??0),Number(a.bearishMomentumScore??0)));
    const classified=live.filter(r=>r.momentumDirection==="bullish"||r.momentumDirection==="bearish");
    const bullishCount=classified.filter(r=>r.momentumDirection==="bullish").length;
    const bearishCount=classified.filter(r=>r.momentumDirection==="bearish").length;
    const sentimentScore=classified.length?Math.round((bullishCount/classified.length)*100):null;
    const marketSentiment={available:classified.length>0,score:sentimentScore,regime:sentimentScore===null?"insufficient_evidence":sentimentScore>=75?"strong_bullish":sentimentScore>=60?"bullish":sentimentScore<=25?"strong_bearish":sentimentScore<=40?"bearish":"neutral",bullishCount,bearishCount,classifiedCount:classified.length,universeCoverage:universe.length?Math.round(live.length/universe.length*1000)/10:0,methodology:"Cross-sectional breadth proxy from live spot change and futures price/OI momentum classifications. It is not participant-level institutional flow and excludes unavailable instruments."};
    return Response.json({ok:true,generatedAt:new Date().toISOString(),universeCount:universe.length,liveCount:live.length,marketSentiment,
      unavailableCount:rows.length-live.length,batchSize,batches:Math.ceil(universe.length/batchSize),successfulBatches,failedBatches,
      rows:live.concat(rows.filter(r=>r.status!=="live")),instrumentMaster:instrumentMasterStatus(),rateLimit:rateScheduler().status(),
      note:"Full active NSE F&O universe. Momentum ranking uses spot price change plus futures price/OI classification. CE/PE chain analysis is loaded per selected underlying by the Options Intelligence engine; it is not falsely inferred for every symbol from spot quotes."});
  } catch(err) {
    return Response.json({ok:false,error:"Full-universe scan failed",detail:err instanceof Error?err.message:String(err),instrumentMaster:instrumentMasterStatus()},{status:502});
  }
}
