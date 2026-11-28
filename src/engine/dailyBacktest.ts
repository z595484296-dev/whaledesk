import {FORMULA_VERSION} from './dailyFormula';
import {readDailySeries,marketCode,type DailySeries} from '../data/quoteFeed';
import {runHistoricalBacktest} from './strategyEngine';
import {annualProfitBefore,compareCompanyGuidance,readCompanyHistory,type CompanyHistory} from '../data/companyHistory';
import type {BacktestRangeKey,StockInfo,Strategy} from '../types';

export type DailyBacktestSnapshot={
  version:1;
  capturedAt:string;
  closedThrough:string;
  benchmark:DailySeries;
  securities:DailySeries[];
  companyHistory?:CompanyHistory[];
};

/** Daily bars are often published before close. At minute precision we use a small post-close buffer. */
export function closedThroughShanghai(now:Date){
 const local=new Date(now.getTime()+8*3600_000).toISOString();
 return local.slice(11,16)>='15:15'?local.slice(0,10):new Date(now.getTime()+8*3600_000-86_400_000).toISOString().slice(0,10);
}
export async function captureDailyBacktest(codes:readonly string[],now=new Date()):Promise<DailyBacktestSnapshot>{
 const unique=[...new Set(codes)].sort();
 if(unique.length<1||unique.length>12||unique.some(c=>!marketCode(c)))throw Error('请选择 1–12 只有效的 A 股代码');
 const [benchmark,...securities]=await Promise.all([readDailySeries('sh000300','none',780),...unique.map(c=>readDailySeries(c,'none',780))]);
 return {version:1,capturedAt:now.toISOString(),closedThrough:closedThroughShanghai(now),benchmark,securities};
}

export async function captureHistoricalBacktest(codes:string[],now=new Date()){
 const snapshot=await captureDailyBacktest(codes,now);
 const companyHistory:CompanyHistory[]=[];
 const unique=[...new Set(codes)].sort();
 for(let i=0;i<unique.length;i+=3){companyHistory.push(...await Promise.all(unique.slice(i,i+3).map(code=>readCompanyHistory(code))));}
 return {...snapshot,companyHistory};
}
export function replayDailyBacktest(snapshot:DailyBacktestSnapshot,strategy:Strategy,options:{rangeKey?:BacktestRangeKey;from?:string;through?:string;enableFees?:boolean;guidanceAboveUpperPct?:number;formulaDate?:string}={}){
 const guidanceMode=strategy.kind==='earnings_surprise'&&options.guidanceAboveUpperPct!==undefined;
 if(strategy.kind!=='box_breakout'&&(!guidanceMode||!snapshot.companyHistory))throw Error('公司预告回测需要披露快照；机构一致预期仍未接入');
 const {rules}=strategy;
 if(rules.excludeST||rules.industries.length||rules.excludeLoss&&!snapshot.companyHistory)throw Error('快照未包含相应历史 ST、财务或行业状态；无法执行该筛选条件');
 const historyByCode=new Map(snapshot.companyHistory?.map(h=>[h.code,h])??[]);
 const comparisons=new Map<string,ReturnType<typeof compareCompanyGuidance>[number]>();
 for(const h of historyByCode.values())for(const row of compareCompanyGuidance(h))comparisons.set(h.code+':'+row.period,row);
 const benchmark=snapshot.benchmark, securities=snapshot.securities;
 if(benchmark.instrument!=='sh000300'||[benchmark,...securities].some(s=>s.provider!=='tencent'||s.adjustment!=='none'||s.tradingTimezone!=='Asia/Shanghai'))throw Error('回测只接受来源和口径一致的原始日 K');
 const sessions=benchmark.bars.filter(b=>b.date<=snapshot.closedThrough);
 const daySet=new Set(sessions.map(b=>b.date));
 const stocks=securities.map(series=>{
  const code=series.instrument.slice(2), bars=series.bars.filter(b=>b.date<=snapshot.closedThrough);
  const first=sessions[0]?.date;
  if(!bars.length||!first||bars.some(b=>b.date>=first&&!daySet.has(b.date)))throw Error(code+' 的行情日期与基准交易日不一致');
  const filings=(guidanceMode?historyByCode.get(code)?.annual??[]:[]).filter(a=>a.published<=snapshot.closedThrough).map(a=>({id:code+':'+a.period,stockCode:code,title:a.notice.title,type:'年报' as const,publishDate:a.published,period:a.period,source:a.notice.url,paragraphs:[]}));
  return {code,name:series.name,pinyin:'',exchange:series.instrument.startsWith('sh')?'SH':'SZ',board:code.startsWith('68')?'科创板':code.startsWith('3')?'创业板':'主板',industry:'',concepts:[],isST:false,isLossMaking:false,isSuspendedToday:false,isLimitUpToday:false,peTtm:null,pb:null,dividendYield:null,revenueGrowth:null,profitGrowth:null,consensusProfitGrowth:null,twoYearHigh:Math.max(...bars.slice(-500).map(b=>b.high)),marketCapBillion:0,turnoverRate:null,bars,intraday:[],filings} satisfies StockInfo;
 });
 const formulaTrace:{code:string;date:string;upper:number|null;volumeRatio:number|null;lookback:number;version:string}[]=[];
 const result=runHistoricalBacktest(strategy,stocks,{...options,data:{
   sessions:sessions.map(b=>b.date),benchmark:sessions,capturedAt:snapshot.capturedAt,
   traceBox:options.formulaDate?(code,day,box)=>{if(day===options.formulaDate)formulaTrace.push({code,date:day,upper:box?.upper??null,volumeRatio:box?.volumeRatio??null,lookback:rules.boxLookbackDays??50,version:FORMULA_VERSION});}:undefined,
   eligibleOn:rules.excludeLoss?(stock,day)=>{
     const profit=annualProfitBefore(historyByCode.get(stock.code),day);
     return profit!==null&&profit>=0;
   }:undefined,
   earningsMatch:guidanceMode?filing=>{
     const c=comparisons.get(filing.id);
     return {matched:!!c&&c.position==='above'&&c.relativeToUpperPct>=(options.guidanceAboveUpperPct??0),
       reason:c?`归母净利润超出公司预告上限 ${c.relativeToUpperPct.toFixed(2)}%（非机构一致预期）`:'可核验的公司预告缺失'};
   }:undefined,
 }});
 const days=result.equityCurve.map(p=>p.date);
 const historicalEvidence=snapshot.companyHistory?stocks.map(s=>{
   const history=historyByCode.get(s.code);
   return {code:s.code,annual:history?.annual??[],annualGaps:history?.annualGaps??[],
     comparisons:history?compareCompanyGuidance(history):[],
     unknownProfitDays:rules.excludeLoss?days.filter(d=>annualProfitBefore(history,d)===null).length:undefined,
     lossDays:rules.excludeLoss?days.filter(d=>(annualProfitBefore(history,d)??0)<0).length:undefined};
 }):undefined;
 return {result,...(options.formulaDate?{formulaTrace}:{}),coverage:stocks.map(s=>{
   const byDate=new Map(s.bars.map(b=>[b.date,b]));
   const missing=days.filter(d=>!byDate.has(d)),suspended=days.filter(d=>byDate.get(d)?.isSuspended===true);
   return {code:s.code,name:s.name,availableDays:days.length-missing.length,missing,suspended};
 }),...(historicalEvidence?{historicalEvidence}:{}),data:{version:snapshot.version,capturedAt:snapshot.capturedAt,provider:'tencent',benchmark:'sh000300',calendar:'沪深300实际有日线的交易日',adjustment:'none',execution:'next-session-open',corporateActions:'不含分红、现金红利和拆并股处理；不可当作总回报'}};
}

