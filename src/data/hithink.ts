import { execFileSync } from 'node:child_process';
import {marketCode} from './quoteFeed';

const base='https://fuyao.aicubes.cn/api/a-share/';
const dayMs=86400000;
let regKeyCache: { value: string | undefined; until: number } | null = null;

/**
 * 读取同花顺 API 密钥：优先使用进程环境变量；
 * 若进程未继承（例如旧桌面托盘进程早于环境变量配置启动），在 Windows 非测试环境下只读兜底查询 HKCU\Environment。
 * 若环境变量被显式置为空字符串（如无密钥回归测试），严格尊重置空不再兜底。
 */
export function resolveHithinkApiKey(): string | undefined {
  if (Object.prototype.hasOwnProperty.call(process.env, 'HITHINK_FINANCE_API_KEY')) {
    const direct = process.env.HITHINK_FINANCE_API_KEY?.trim();
    return direct || undefined;
  }
  if (process.platform !== 'win32' || process.env.VITEST) return undefined;
  if (regKeyCache && regKeyCache.until > Date.now()) return regKeyCache.value;
  try {
    const out = execFileSync('reg.exe', ['query', 'HKCU\\Environment', '/v', 'HITHINK_FINANCE_API_KEY'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
    });
    const match = out.match(/HITHINK_FINANCE_API_KEY\s+REG_(?:EXPAND_)?SZ\s+(.+)/i);
    const value = match?.[1]?.trim() || undefined;
    regKeyCache = { value, until: Date.now() + 30_000 };
    return value;
  } catch {
    regKeyCache = { value: undefined, until: Date.now() + 15_000 };
    return undefined;
  }
}
const localDay=(ms:number)=>new Date(ms+8*3600000).toISOString().slice(0,10);
const dateMs=(d:unknown)=>{
  if(typeof d!=='string'||!/^\d{4}-\d\d-\d\d$/.test(d))throw Error('日期必须是 YYYY-MM-DD');
  const t=Date.parse(d+'T00:00:00+08:00');
  if(!Number.isFinite(t)||localDay(t)!==d)throw Error('日期无效');
  return t;
};
const numberOrNull=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?v:null;
const time=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0&&v<4102444800000;
export async function hithinkQuery(a:Record<string,unknown>){
  const kind=a.kind, code=String(a.code??'');
  const dated=kind==='daily'||kind==='calendar';
  if(!dated&&kind!=='snapshot'&&kind!=='breadth')throw Error('不支持的查询类型');
  if(!dated&&(a.start!==undefined||a.end!==undefined))throw Error('此项只提供最近快照，不支持历史日期');
  if((kind==='breadth'||kind==='calendar')&&a.code!==undefined)throw Error('此项是全市场数据，不接受个股代码');
  if((kind==='snapshot'||kind==='daily')&&!marketCode(code))throw Error('请输入支持的六位股票代码');
  const id=code+(code.startsWith('6')?'.SH':'.SZ');
  const start=dated?dateMs(a.start):0,end=dated?dateMs(a.end):0;
  if(dated&&(end<start||end-start>dayMs*92))throw Error('请查询不超过 93 个自然日的区间');
  const key=resolveHithinkApiKey();
  if(!key)throw Error('同花顺密钥未加载，请检查用户环境变量并重新打开 Harness');
  const path=kind==='daily'?'prices/historical?'+new URLSearchParams({thscode:id,interval:'1d',adjust:'none',start:String(start),end:String(end+dayMs-1)}):
    kind==='snapshot'?'prices/snapshot?thscodes='+id:kind==='calendar'?'calendar/trading-days':'special-data/limit-up-statistics';
  let j;
  try{
    const res=await fetch(base+path,{headers:{'X-api-key':key},redirect:'error',signal:AbortSignal.timeout(8000)});
    if(!res.ok)throw Error();j=await res.json();
  }catch{throw Error('同花顺请求失败或超时');}
  if(j?.code!==0||!j.data)throw Error('同花顺未返回数据，业务码 '+(typeof j?.code==='number'?j.code:'未知'));
  const d=j.data,meta={source:'hithink',kind,timestamp:numberOrNull(d.timestamp)};
  if(kind==='breadth'){
    dateMs(d.trade_date);
    return {...meta,date:d.trade_date,limitUp:numberOrNull(d.limit_up_stock_count),opened:numberOrNull(d.open_stock_count),sealRatio:numberOrNull(d.seal_rate)};
  }
  if(!Array.isArray(d.item))throw Error('同花顺响应格式无效');
  if(kind==='snapshot'){
    const r=d.item.find((x:any)=>x.thscode===id);
    if(!r)throw Error('同花顺未返回指定证券');
    return {...meta,code,price:numberOrNull(r.last_price),previousClose:numberOrNull(r.prev_price),volumeShares:numberOrNull(r.volume),amountYuan:numberOrNull(r.turnover)};
  }
  if(kind==='calendar'){
    const days:string[]=[...new Set<string>(d.item.map((x:any)=>{
      if(!time(x.date_ms)||localDay(x.date_ms).replaceAll('-','')!==x.date)throw Error('同花顺交易日历日期无效');
      return localDay(x.date_ms);
    }))].sort();
    const from=days[0],to=days.at(-1);
    if(!from||!to)throw Error('同花顺未返回日历覆盖范围');
    return {...meta,firstReported:from,lastReported:to,withinReportedRange:String(a.start)>=from&&String(a.end)<=to,days:days.filter(x=>x>=String(a.start)&&x<=String(a.end))};
  }
  const seen=new Set<string>();
  const bars=d.item.map((x:any)=>{
    if(!time(x.date_ms))throw Error('日 K 日期无效');
    const date=localDay(x.date_ms);
    if(date<String(a.start)||date>String(a.end)||seen.has(date))throw Error('日 K 日期重复或越界');
    seen.add(date);
    const prices=[x.open_price,x.high_price,x.low_price,x.close_price];
    if(prices.some(v=>numberOrNull(v)===null||v<=0)||x.high_price<Math.max(x.open_price,x.close_price)||x.low_price>Math.min(x.open_price,x.close_price)||numberOrNull(x.volume)===null||x.volume<0)throw Error('同花顺日 K 记录不完整');
    return {date,open:x.open_price,high:x.high_price,low:x.low_price,close:x.close_price,volumeShares:x.volume,amountYuan:numberOrNull(x.turnover)};
  }).sort((u:{date:string},v:{date:string})=>u.date.localeCompare(v.date));
  return {...meta,code,adjustment:'none',bars};
}
