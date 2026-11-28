import {describe,it,expect} from 'vitest';
import {annualProfitBefore,buildCompanyHistory,compareCompanyGuidance,shDay,type CompanyNotice} from './companyHistory';
const notice=(id:string,published:string,title:string,code='601138'):CompanyNotice=>({id,published,title,code,url:'https://static.cninfo.com.cn/'+id+'.PDF'});
const one=notice('1','2026-03-11','2025年年度报告'),two=notice('2','2025-04-30','2024年年度报告'),for1=notice('3','2026-01-29','2025年度业绩预增公告'),future=notice('4','2026-03-11','2025年度业绩预告');
const row=(period:string,day:string,update:string,value:number,code='601138')=>({SECURITY_CODE:code,REPORTDATE:period,NOTICE_DATE:day,UPDATE_DATE:update,PARENT_NETPROFIT:value});
const f=(n:CompanyNotice,low=-210,high=-180)=>({SECURITY_CODE:n.code,REPORT_DATE:'2025-12-31',NOTICE_DATE:n.published,PREDICT_FINANCE_CODE:'004',PREDICT_AMT_LOWER:low,PREDICT_AMT_UPPER:high});
describe('公司披露按可知日期使用',()=>{
 it('晚近更新的旧年度比较数不能当作历史已知，披露同日也不用',()=>{
  const h=buildCompanyHistory('601138','2026-11-21',[one,two],[for1,future],[],[row('2025-12-31',one.published,one.published,-204),row('2024-12-31',two.published,one.published,500)], [f(for1),f(future)]);
  expect(h.annualGaps.map(g=>g.period)).toEqual(['2024-12-31']);
  expect(annualProfitBefore(h,'2026-03-11')).toBeNull();
  expect(annualProfitBefore(h,'2026-03-12')).toBe(-204);
  expect(compareCompanyGuidance(h)[0]).toMatchObject({position:'inside',forecast:{published:for1.published}});
 });
 it('新财报找不到原数值时不退回旧盈利记录；修正预告不能被旧预告替代',()=>{
  const correction=notice('6','2026-03-01','2025年度业绩预告修正公告');
  const h=buildCompanyHistory('601138','2026-11-21',[one,two],[for1,correction],[],[row('2024-12-31',two.published,two.published,500),row('2025-12-31',one.published,one.published,-200,'000001')], [f(for1)]);
  expect(annualProfitBefore(h,'2026-03-11')).toBe(500);expect(annualProfitBefore(h,'2026-03-12')).toBeNull();
  const h2=buildCompanyHistory('601138','2026-11-21',[one,two],[for1,correction],[],[row('2025-12-31',one.published,one.published,-200)], [f(for1)]);
  expect(compareCompanyGuidance(h2)).toEqual([]);
 });
 it('日期按中国市场使用，并核对负数预告区间的超出方向',()=>{
  expect(shDay(Date.parse('2026-04-17T16:00:00Z'))).toBe('2026-04-18');
  const h=buildCompanyHistory('601138','2026-11-21',[one],[for1],[],[row('2025-12-31',one.published,one.published,-100)], [f(for1)]);
  expect(compareCompanyGuidance(h)[0]).toMatchObject({position:'above',relativeToUpperPct:expect.closeTo(44.44,1)});
 });
});
