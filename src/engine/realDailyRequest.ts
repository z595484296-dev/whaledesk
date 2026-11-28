import { INITIAL_STRATEGIES } from '../data/initialState';
import { captureDailyBacktest,replayDailyBacktest } from './dailyBacktest';
import { priceBacktestStrategy } from './backtestRequest';

export type DailyRequest={codes?:unknown;rangeKey?:unknown;strategy?:unknown;enableFees?:boolean;allowPriceOnly?:boolean;formulaDate?:unknown};
export async function runDailyRequest(body:DailyRequest){
 const range=body?.rangeKey??'1y';
 if(!Array.isArray(body?.codes)||body.codes.some(c=>typeof c!=='string')||(range!=='6m'&&range!=='1y'&&range!=='all'))throw Error('需要证券代码数组和有效回测区间');
 const template=INITIAL_STRATEGIES.find(s=>s.kind==='box_breakout')!;
 const baseline={...template,id:'daily-box-price-v1',name:'日 K 价格形态（无财务筛选）',version:1,rules:{...template.rules,excludeST:false,excludeLoss:false,industries:[]}};
 const {strategy,omittedFilters}=priceBacktestStrategy(body.strategy??baseline,body.allowPriceOnly===true,template);
 const enableFees=body.enableFees!==false;
 const formulaDate=body.formulaDate;if(formulaDate!==undefined&&(typeof formulaDate!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(formulaDate)))throw Error('公式核对日期无效');
 const reply=replayDailyBacktest(await captureDailyBacktest(body.codes),strategy,{rangeKey:range,enableFees,formulaDate});
 reply.result.marketData={provider:'tencent',adjustment:'none',execution:'next-session-open',fees:enableFees,omittedFilters,coverage:reply.coverage};
 return reply;
}

