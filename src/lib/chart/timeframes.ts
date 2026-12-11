export type ChartCandle={time:number;open:number;high:number;low:number;close:number;volume:number};

/** Aggregate 1-minute candles into an IST 09:15-anchored intraday timeframe. */
export function aggregateIntradayCandles(candles:ChartCandle[],minutes:1|2|3|5|10|15):ChartCandle[]{
 const bucketMs=minutes*60_000,istOffset=330*60_000,sessionOffset=555*60_000;
 const grouped=new Map<number,ChartCandle>();
 for(const candle of [...candles].sort((a,b)=>a.time-b.time)){
  const ist=candle.time+istOffset,day=Math.floor(ist/86_400_000)*86_400_000,open=day+sessionOffset;
  const start=open+Math.floor((ist-open)/bucketMs)*bucketMs-istOffset;
  const current=grouped.get(start);
  if(!current)grouped.set(start,{...candle,time:start});
  else{current.high=Math.max(current.high,candle.high);current.low=Math.min(current.low,candle.low);current.close=candle.close;current.volume+=candle.volume;}
 }
 return Array.from(grouped.values()).sort((a,b)=>a.time-b.time);
}

/** Merge the live 1-minute forming candle into its current selected bucket. */
export function mergeFormingCandle(completed:ChartCandle[],forming:ChartCandle|null,minutes:1|2|3|5|10|15):ChartCandle[]{
 if(!forming)return completed;
 const aggregated=[...completed];const bucketMs=minutes*60_000,istOffset=330*60_000,sessionOffset=555*60_000;
 const ist=forming.time+istOffset,day=Math.floor(ist/86_400_000)*86_400_000,open=day+sessionOffset;
 const start=open+Math.floor((ist-open)/bucketMs)*bucketMs-istOffset;
 const last=aggregated.at(-1);
 if(last?.time===start){last.high=Math.max(last.high,forming.high);last.low=Math.min(last.low,forming.low);last.close=forming.close;last.volume+=forming.volume;}
 else aggregated.push({...forming,time:start});
 return aggregated;
}
