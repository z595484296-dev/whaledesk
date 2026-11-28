import {describe,it,expect} from 'vitest';
import {priceBacktestStrategy} from './backtestRequest';
import {INITIAL_STRATEGIES} from '../data/initialState';
const template=INITIAL_STRATEGIES[0];
describe('策略页真实回测参数',()=>{
 it('明确选择价格规则前不跳过历史筛选；选定后原策略不变',()=>{
  const custom={...template,id:'my-strategy',version:8,rules:{...template.rules,industries:['电力'],breakoutVolumeRatio:2.3,stopLossPct:7}};
  expect(()=>priceBacktestStrategy(custom,false,template)).toThrow('仅回测价格');
  const reply=priceBacktestStrategy(custom,true,template);
  expect(reply.omittedFilters).toEqual(['行业','历史 ST','历史盈亏','历史股息率']);
  expect(reply.strategy).toMatchObject({id:'my-strategy',version:8,rules:{breakoutVolumeRatio:2.3,stopLossPct:7,industries:[],excludeST:false,excludeLoss:false}});
  expect(custom.rules.excludeST).toBe(true);
 });
 it('拒绝用价格策略冒充年报回测，拒绝坏参数',()=>{
  expect(()=>priceBacktestStrategy({...template,kind:'earnings_surprise'},true,template)).toThrow('价格形态');
  expect(()=>priceBacktestStrategy({...template,rules:{...template.rules,initialCapital:'1'}},true,template)).toThrow('initialCapital');
 });
});
