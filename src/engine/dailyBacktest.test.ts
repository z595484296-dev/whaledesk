import {describe,expect,it} from 'vitest';
import {closedThroughShanghai,replayDailyBacktest,type DailyBacktestSnapshot} from './dailyBacktest';
import {INITIAL_STRATEGIES} from '../data/initialState';
import type {KlineBar} from '../types';

const dates=Array.from({length:18},(_,i)=>'2026-08-'+String(i+1).padStart(2,'0'));
const make=(date:string,p=10,open=p):KlineBar=>({date,open,close:p,high:Math.max(open,p)+.1,low:Math.min(open,p)-.1,volume:100,amount:0,adjFactor:1});
const all=dates.map((d,i)=>make(d,i===7?12:10,i===8?11:undefined));
const resume=make(dates[13],9,9.7);
const bars=all.filter((_,i)=>i<10||i>12).map(b=>b.date===resume.date?resume:b);
const common={provider:'tencent',adjustment:'none',tradingTimezone:'Asia/Shanghai'} as const;
const snapshot:DailyBacktestSnapshot={version:1,capturedAt:'2026-08-20T08:00:00Z',closedThrough:dates.at(-1)!,benchmark:{...common,instrument:'sh000300',name:'沪深300',volumeUnit:'index-provider',bars:dates.map((d,i)=>make(d,100+i))},securities:[{...common,instrument:'sz002274',name:'测试',volumeUnit:'share',bars}]};
const original=INITIAL_STRATEGIES[0];
const strategy={...original,rules:{...original.rules,excludeST:false,excludeLoss:false,industries:[],boxLookbackDays:5,minDrawdownFrom2YHighPct:0,breakoutVolumeRatio:1,maxBoxAmplitudePct:100,holdingTradingDays:1,stopLossPct:50}};
const options={from:dates[0],enableFees:false};
describe('交易日对齐',()=>{
 it('当日收盘生成信号，次日开盘买入；卖出遇停牌等到实际复牌日',()=>{
   const result=replayDailyBacktest(snapshot,strategy,options);
   expect(result.coverage[0].missing).toEqual(dates.slice(10,13));
   expect(result.result.trades).toHaveLength(1);
   expect(result.result.trades[0]).toMatchObject({buySignalDate:dates[7],buyDate:dates[8],buyPrice:11,sellSignalDate:dates[9],sellDate:dates[13],sellPrice:9.7});
   expect(result.result.equityCurve.slice(9,13).map(d=>d.strategyPct)).toEqual(Array(4).fill(result.result.equityCurve[9].strategyPct));
   expect(replayDailyBacktest(JSON.parse(JSON.stringify(snapshot)),strategy,options)).toEqual(result);
 });
 it('核对值来自逐日信号扫描；缺日为空，恢复当日只使用此前有效K线',()=>{
   const run=(date:string)=>replayDailyBacktest(snapshot,strategy,{...options,formulaDate:date}).formulaTrace![0];
   expect(run(dates[11])).toMatchObject({code:'002274',date:dates[11],upper:null,volumeRatio:null});
   expect(run(dates[13])).toMatchObject({code:'002274',upper:12.1,volumeRatio:1});
   // Partial history: five preceding volumes are known before a 10-bar breakout exists.
   expect(replayDailyBacktest(snapshot,{...strategy,rules:{...strategy.rules,boxLookbackDays:10}},{...options,formulaDate:dates[5]}).formulaTrace![0]).toMatchObject({upper:null,volumeRatio:1});
 });
 it('买入遇缺日时不借复牌行情成交，也不使用后续行情补日期',()=>{
   const withoutEntry={...snapshot,securities:[{...snapshot.securities[0],bars:bars.filter(b=>b.date!==dates[8])}]};
   const r=replayDailyBacktest(withoutEntry,strategy,options);
   expect(r.result.totalTrades).toBe(0);expect(r.result.openPositionsCount).toBe(0);
 });
 it('只使用收盘可确认的数据；不接受前复权混入或错历',()=>{
   expect(closedThroughShanghai(new Date('2026-11-20T07:14:59Z'))).toBe('2026-11-19');
   expect(closedThroughShanghai(new Date('2026-11-20T07:15:00Z'))).toBe('2026-11-20');
   const r=replayDailyBacktest({...snapshot,closedThrough:dates[9]},strategy,options);
   expect(r.result.endDate).toBe(dates[9]);expect(r.result.totalTrades).toBe(0);
   expect(()=>replayDailyBacktest({...snapshot,securities:[{...snapshot.securities[0],adjustment:'qfq'}]},strategy,options)).toThrow('原始日 K');
   expect(()=>replayDailyBacktest({...snapshot,benchmark:{...snapshot.benchmark,bars:snapshot.benchmark.bars.filter(b=>b.date!==dates[1])}},strategy,options)).toThrow('不一致');
 });
});
