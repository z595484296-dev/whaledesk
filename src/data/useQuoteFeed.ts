import { useEffect, useState } from 'react';
import { STOCK_MAP } from './aSharesData';
import { marketCode, readFrame, type Frame, type Mode } from './quoteFeed';
import { resolveCode } from './quoteCatalog';
import { MARKET_INDICES } from './aSharesData';
import { readIndices } from './marketIndices';
let indexJob:Promise<typeof MARKET_INDICES>|undefined;
export function useIndices(){
  const [rows,setRows]=useState(MARKET_INDICES);
  useEffect(()=>{let active=true;
    const refresh=()=>{if(document.visibilityState==='hidden')return;
      indexJob??=fetch('/whaledesk-api/indices',{signal:AbortSignal.timeout(6500)}).then(r=>r.json()).then(j=>{if(!Array.isArray(j)||j.length!==5)throw Error();return (j as typeof rows).map((row,i) => row.source === 'tencent' && row.code === MARKET_INDICES[i].code ? row : MARKET_INDICES[i]);}).catch(()=>readIndices()).finally(()=>{indexJob=undefined;});
      void indexJob.then(v=>{if(active)setRows(v);});
    };refresh();const timer=setInterval(refresh,60000);return()=>{active=false;clearInterval(timer);};
  },[]);return rows;
}
import type { ChartPeriod } from '../types';

type Part='day'|'intraday'|'60m';
const cache=new Map<string,{at:number;value:Frame}>();
const jobs=new Map<string,Promise<Frame>>();
export function clientFrame(query:string,adj:Mode='qfq',part:Part='day'){
  const key=[query,adj,part].join(':');const old=cache.get(key);
  if(old&&Date.now()-old.at<(old.value.cached?15000:60000))return Promise.resolve(old.value);
  const existing=jobs.get(key);if(existing)return existing;
  const job=(async()=>{
    let frame:Frame;
    try{
      const r=await fetch('/whaledesk-api/quote?'+new URLSearchParams({q:query,adj,period:part}),{signal:AbortSignal.timeout(17000)});
      if(!r.headers.get('content-type')?.includes('application/json'))throw Error('standalone');
      if(!r.ok) throw Error('unavailable');
      frame=await r.json();
      if(frame.source!=='tencent'||!frame.stock?.bars?.length||marketCode(query)&&frame.stock.code!==query)throw Error('invalid frame');
    }catch{
      try {
        const code = await resolveCode(query);
        if (!code) throw Error('未找到证券');
        frame = await readFrame(code, adj, part);
      } catch (error) {
        if (old?.value.source !== 'tencent') throw error;
        frame = { ...old.value, cached: true };
      }
    }
    if(!STOCK_MAP[frame.stock.code])STOCK_MAP[frame.stock.code]=frame.stock;
    if(cache.size>180)cache.delete(cache.keys().next().value!);
    cache.set(key,{at:Date.now(),value:frame});return frame;
  })().finally(()=>jobs.delete(key));jobs.set(key,job);return job;
}
export function useFrame(code:string,mode:Mode,period:ChartPeriod){
  const part=period==='intraday'||period==='60m'?period:'day', adj=part==='day'?mode:'none';
  const key=[code,adj,part].join(':');
  const [loaded,setLoaded]=useState<{key:string;value:Frame}>();
  useEffect(()=>{let active=true;
    const refresh=()=>{if(document.visibilityState==='hidden')return;void clientFrame(code,adj,part).then(value=>{if(active)setLoaded({key,value});}).catch(()=>{});};
    refresh();const timer=setInterval(refresh,60000); document.addEventListener('visibilitychange',refresh);
    return()=>{active=false;clearInterval(timer);document.removeEventListener('visibilitychange',refresh);};
  },[code,adj,part,key]);
  return loaded?.key===key?loaded.value:cache.get(key)?.value;
}
export function useQuoteList(codes:string[]){
  const key=Array.from(new Set(codes)).sort().join(',');
  const [stocks,setStocks]=useState<Record<string,Frame['stock']>>({});
  useEffect(()=>{let active=true,busy=false;
    async function update(){ if(busy||document.visibilityState==='hidden')return;busy=true;
      const items=key.split(',').filter(Boolean); let index=0;
      async function worker(){while(active&&index<items.length){const code=items[index++];try{const frame=await clientFrame(code);if(active)setStocks(s=>({...s,[code]:frame.stock}));}catch{/* keep the existing row */}}}
      try{await Promise.all([worker(),worker()]);}finally{busy=false;}
    }
    void update();const id=setInterval(update,60000);return()=>{active=false;clearInterval(id);};
  },[key]);return stocks;
}
export function useSymbolSearch(text:string,local:Frame['stock'][]){
  const [remote,setRemote]=useState<{key:string;stock:Frame['stock']}>();
  const key=text.trim(),exact=local.find(s=>s.code===key||s.name===key||s.pinyin===key.toUpperCase());
  useEffect(()=>{if(!key||key.length<2||(!exact&&/^\d+$/.test(key)&&!marketCode(key)))return;
    let active=true;const id=setTimeout(()=>{void clientFrame(exact?.code??key).then(f=>{if(active)setRemote({key,stock:f.stock});}).catch(()=>{});},280);
    return()=>{active=false;clearTimeout(id);};
  },[key,exact?.code]);
  return remote?.key===key?[remote.stock,...local.filter(s=>s.code!==remote.stock.code)]:local;
}
