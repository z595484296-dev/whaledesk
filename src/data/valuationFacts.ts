import { marketCode, readDailySeries, type DailySeries } from './quoteFeed';

export function validValuationQuery(code:string, day?:string) {
  if (!marketCode(code)) return false;
  if (day === undefined) return true;
  const stamp = Date.parse(day+'T00:00:00Z');
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0,10)===day;
}
const metric=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)?v:null;
export function parseValuation(raw:any,code:string,day?:string) {
  if (raw?.success===false && raw.code===9201 && raw.result===null) return null;
  const rows=raw?.result?.data;
  if(raw?.success!==true || !Array.isArray(rows)) throw Error('东方财富估值接口未返回有效结果');
  if(!rows.length) return null;
  const r=rows[0], date=String(r?.TRADE_DATE??'').slice(0,10);
  if(rows.length!==1 || r?.SECUCODE!==code+(code.startsWith('6')?'.SH':'.SZ') || r.SECURITY_CODE!==code || !validValuationQuery(code,date) || (day!==undefined&&day!==date))
    throw Error('估值记录的证券或日期不匹配');
  return {date,sector:typeof r.BOARD_NAME==='string'?r.BOARD_NAME:null,close:metric(r.CLOSE_PRICE),peTtm:metric(r.PE_TTM),pbMrq:metric(r.PB_MRQ),psTtm:metric(r.PS_TTM),marketCapYuan:metric(r.TOTAL_MARKET_CAP)};
}
export function compareValuation(code:string,record:NonNullable<ReturnType<typeof parseValuation>>,series?:DailySeries) {
  const result=(status:string,dailyClose:number|null=null)=>({source:'tencent' as const,adjustment:'none' as const,status,dailyClose});
  if(!series || series.provider!=='tencent'||series.instrument!==(code.startsWith('6')?'sh':'sz')+code||series.adjustment!=='none'||!series.bars.length) return result('unavailable');
  if(record.date<series.bars[0].date||record.date>series.bars.at(-1)!.date) return result('outside-coverage');
  const bar=series.bars.find(b=>b.date===record.date);
  if(!bar||bar.isSuspended||!(bar.volume>0)) return result('no-traded-bar');
  if(record.close===null||record.close<=0) return result('unavailable',bar.close);
  return result(Math.round(record.close*100)===Math.round(bar.close*100)?'match':'mismatch',bar.close);
}
async function load(code:string,day?:string){
  const filter='(SECURITY_CODE="'+code+'")'+(day?"(TRADE_DATE='"+day+"')":'');
  const query=new URLSearchParams({reportName:'RPT_VALUEANALYSIS_DET',columns:'SECUCODE,SECURITY_CODE,TRADE_DATE,BOARD_NAME,CLOSE_PRICE,PE_TTM,PB_MRQ,PS_TTM,TOTAL_MARKET_CAP',filter,sortColumns:'TRADE_DATE',sortTypes:'-1',pageSize:'1'});
  const res=await fetch('https://datacenter-web.eastmoney.com/api/data/v1/get?'+query,{signal:AbortSignal.timeout(7000)});
  if(!res.ok)throw Error('东方财富估值暂不可用');
  const record=parseValuation(await res.json(),code,day);
  const verification=record?compareValuation(code,record,await readDailySeries(code,'none',780).catch(()=>undefined)):null;
  return {code,source:'eastmoney' as const,requestedDate:day??null,record,verification};
}
export type ValuationFacts=Awaited<ReturnType<typeof load>>;
const cached=new Map<string,{until:number;v:Promise<ValuationFacts>}>();
export function readValuationFacts(code:string,day?:string){
  if(!validValuationQuery(code,day))throw Error('请输入有效股票代码和日期 YYYY-MM-DD');
  const key=code+':'+(day??'latest'),hit=cached.get(key);
  if(hit&&Date.now()<hit.until)return hit.v;
  if(cached.size>=128)cached.delete(cached.keys().next().value!);
  const entry={until:Date.now()+60000,v:load(code,day)};
  cached.set(key,entry);
  entry.v.catch(()=>{if(cached.get(key)===entry)cached.delete(key);});
  return entry.v;
}
