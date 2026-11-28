import { STOCK_MAP } from './aSharesData';
import type { StockInfo, KlineBar, IntradayPoint } from '../types';

export type DailySeries = { provider: 'tencent'; instrument: string; name: string; adjustment: Mode; tradingTimezone: 'Asia/Shanghai'; volumeUnit: 'share'|'index-provider'; bars: KlineBar[] };
// Older host replies can still carry this source tag; consumers reject them.
export type Frame = { stock: StockInfo; source: 'tencent'|'demo'; quoteDateConfirmed?:boolean; cached?:boolean; date: string; amount: number|null; minuteBars?: KlineBar[]; daily?: Omit<DailySeries,'bars'> };
export type Mode = 'qfq'|'none';
type Part = 'day'|'intraday'|'60m';
export const marketCode = (s: string) => /^(?:60[0135]|688|689|000|001|002|003|300|301)\d{3}$/.test(s);
function num(x:unknown) {
  if(typeof x!=='number' && !(typeof x==='string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(x.trim()))) return null;
  return Number.isFinite(Number(x)) ? Number(x) : null;
}
const positive = (x:unknown) => (num(x)??0)>0;
function fromRows(rows:unknown, hourly=false, volumeScale=100):KlineBar[] {
  if(!Array.isArray(rows)) throw Error('行情缺少日线');
  const out:KlineBar[]=[];
  for(const r of rows) {
    if(!Array.isArray(r)||!r.slice(1,5).every(positive)||r.length<6||num(r[5])===null||+r[5]<0) continue;
    const [d,o,c,h,l,v] = r;
    const date=hourly?String(d).replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)$/, '$1-$2-$3 $4:$5'):String(d);
    if(!(hourly?/^\d{4}-\d\d-\d\d \d\d:\d\d$/:/^\d{4}-\d\d-\d\d$/).test(date) || date<=(out.at(-1)?.date??'') || +l>Math.min(+o,+c)||+h<Math.max(+o,+c)) continue;
    const day=Date.parse(date+'T00:00:00Z');
    if(!hourly && (!Number.isFinite(day)||new Date(day).toISOString().slice(0,10)!==date)) continue;
    out.push({date,open:+o,high:+h,low:+l,close:+c,volume:+v*volumeScale,amount:NaN,adjFactor:1,...(!hourly&&+v===0?{isSuspended:true}:{})});
  }
  if(!out.length) throw Error('行情未返回有效价格');
  return out;
}
const mem=new Map<string,{until:number;frame:Frame}>();
const pending=new Map<string,Promise<Frame>>();
export async function tencentPayload(path:string,id:string,signal?:AbortSignal) {
  for (const host of ['proxy.finance.qq.com/ifzqgtimg','ifzq.gtimg.cn']) {
    try {
      const timeout=AbortSignal.timeout(5500);
      const response=await fetch('https://'+host+'/appstock/app/'+path,{signal:signal?AbortSignal.any([signal,timeout]):timeout});
      if(!response.ok) throw Error('行情服务未响应');
      const data=(await response.json()).data?.[id];
      if(!data || data.qt?.[id]?.[2]!==id.slice(2)) throw Error('证券不匹配');
      return data;
    } catch(error) { signal?.throwIfAborted(); if(host==='ifzq.gtimg.cn') throw error; }
  }
}
async function loadTencentDay(instrument:string,mode:Mode,count:number,index=false,signal?:AbortSignal) {
  const s=await tencentPayload('newfqkline/get?param='+instrument+',day,,,'+count+','+(mode==='qfq'?'qfq':''),instrument,signal);
  // A raw bar must never be returned under a front-adjusted key.
  const bars=fromRows(mode==='qfq'?s.qfqday:s.day,false,index?1:100);
  const meta:Omit<DailySeries,'bars'>={provider:'tencent',instrument,name:String(s.qt[instrument][1]||instrument),adjustment:mode,tradingTimezone:'Asia/Shanghai',volumeUnit:index?'index-provider':'share'};
  return {bars,meta,q:s.qt[instrument]};
}
export async function readDailySeries(code:string,mode:Mode,count=520,signal?:AbortSignal):Promise<DailySeries>{
  const index=code==='sh000300';
  if(!index&&!marketCode(code))throw Error('不支持的证券代码');
  if(index&&mode!=='none')throw Error('指数只提供原始点位');
  const instrument=index?code:(code.startsWith('6')?'sh':'sz')+code;
  const {bars,meta}=await loadTencentDay(instrument,mode,Math.min(1000,Math.max(2,Math.round(count))),index,signal);
  return {...meta,bars};
}
export async function readFrame(code:string,mode:Mode='qfq',part:Part='day'):Promise<Frame> {
  if(!marketCode(code)) throw Error('不支持的证券代码');
  const key=[code,mode,part].join(':');
  const known=mem.get(key); if(known&&known.until>Date.now()) return known.frame;
  const prior=pending.get(key); if(prior) return prior;
  const id=(code.startsWith('6')?'sh':'sz')+code;
  const task=(async():Promise<Frame>=>{
    try{
      if(part!=='day'){
        const daily=await readFrame(code,mode,'day');
        if(part==='60m'){
          const v=await tencentPayload('kline/mkline?param='+id+',m60,,320',id);
          const minuteBars=fromRows(v.m60,true);
          return {...daily,minuteBars};
        }
        const p=await tencentPayload('minute/query?code='+id,id);
        let prev=0; const intraday:IntradayPoint[]=[];
        for(const entry of p?.data?.data??[]){
          const [t,price,cum,amt]=String(entry).split(/\s+/);
          if(!/^\d{4}$/.test(t)||!positive(price)||!positive(cum)||+cum<prev) continue;
          intraday.push({time:t.slice(0,2)+':'+t.slice(2),price:+price,avgPrice:positive(amt)?+amt/(+cum*100):+price,volume:(+cum-prev)*100}); prev=+cum;
        }
        if(!intraday.length||String(p.data.date).replace(/-/g,'')!==daily.date.replace(/-/g,'')) throw Error('分时不可用');
        return {...daily,stock:{...daily.stock,intraday}};
      }
      const {bars,meta,q}=await loadTencentDay(id,mode,520);
      const last=bars.at(-1)!, stamp=String(q[30]??'').slice(0,8);
      const current=stamp===last.date.replace(/-/g,'');
      const amount=current && num(q[37])!==null ? Number(q[37])*10000 : null;
      if(amount!==null) last.amount=amount;
      const base=STOCK_MAP[code];
      const stock:StockInfo={
        code,name:q[1],pinyin:base?.pinyin??'',aliases:base?.aliases,exchange:code.startsWith('6')?'SH':'SZ',
        board:code.startsWith('68')?'科创板':code.startsWith('3')?'创业板':'主板',
        industry:base?.industry??'',concepts:[],isST:/ST/.test(q[1]),isLossMaking:false,
        isSuspendedToday:num(q[6])===0 || !!last.isSuspended || (/^\d{8}$/.test(stamp) && stamp > last.date.replace(/-/g,'')),isLimitUpToday:current&&last.low===last.high&&last.close===num(q[47]),
        peTtm:current?num(q[39]):null,pb:current?num(q[46]):null,dividendYield:null,revenueGrowth:null,profitGrowth:null,consensusProfitGrowth:null,
        twoYearHigh:Math.max(...bars.slice(-500).map(b=>b.high)),marketCapBillion:current?(num(q[45])??0):0,turnoverRate:current?num(q[38]):null,
        bars,intraday:[],filings:[],
      };
      return {stock,source:'tencent',quoteDateConfirmed:current,date:last.date,amount,daily:meta};
    }catch{ if(known?.frame.source==='tencent')return {...known.frame,cached:true};throw Error('暂未取得该证券的真实行情'); }
  })().then(frame=>{if(mem.size>180)mem.delete(mem.keys().next().value!);mem.set(key,{frame,until:Date.now()+(frame.cached?15000:60000)});return frame;}).finally(()=>pending.delete(key));
  pending.set(key,task);return task;
}
