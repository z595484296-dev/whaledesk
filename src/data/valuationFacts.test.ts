import {describe,it,expect} from 'vitest';
import {validValuationQuery,parseValuation,compareValuation} from './valuationFacts';
import type {DailySeries} from './quoteFeed';
const code='002274',d='2026-09-02',r={SECUCODE:'002274.SZ',SECURITY_CODE:code,TRADE_DATE:d,PE_TTM:-2,PB_MRQ:0,PS_TTM:null,CLOSE_PRICE:7.12};
const raw=(row:object)=>({success:true,result:{data:[row]}});
const record=parseValuation(raw(r),code,d)!;
const series={provider:'tencent',instrument:'sz002274',adjustment:'none',bars:[{date:'2026-08-25',close:6.47,volume:12},{date:d,close:7.12,volume:120}]} as DailySeries;
describe('独立估值与日线核对',()=>{
 it('拒绝非法日、错证券和错日，不用前一日代替',()=>{
   expect(validValuationQuery(code,'2026-02-30')).toBe(false);
   expect(()=>parseValuation(raw({...r,SECUCODE:'601138.SH'}),code,d)).toThrow();
   expect(()=>parseValuation(raw(r),code,'2026-09-01')).toThrow();
 });
 it('数据空、服务异常、负估值和零不混淆',()=>{
   expect(parseValuation({success:false,code:9201,result:null},code,d)).toBeNull();
   expect(()=>parseValuation({success:false,code:500},code,d)).toThrow();
   expect([record.peTtm,record.pbMrq,record.psTtm]).toEqual([-2,0,null]);
 });
 it('只核验同股票同日未复权价，保留差异',()=>{
   expect(compareValuation(code,record,series).status).toBe('match');
   expect(compareValuation(code,{...record,close:7.11},series).status).toBe('mismatch');
   expect(compareValuation(code,record,{...series,adjustment:'qfq'}).status).toBe('unavailable');
   expect(compareValuation('601138',record,series).status).toBe('unavailable');
 });
 it('估值记录不替代缺失的成交，不把越界等同停牌',()=>{
   expect(compareValuation(code,{...record,date:'2026-09-01'},series).status).toBe('no-traded-bar');
   expect(compareValuation(code,{...record,date:'2026-08-01'},series).status).toBe('outside-coverage');
   expect(compareValuation(code,record).status).toBe('unavailable');
 });
});
