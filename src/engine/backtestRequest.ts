import type {Strategy,StrategyRules} from '../types';

export function priceBacktestOmissions(rules:StrategyRules){
 const disabled = new Set(Array.isArray(rules.disabledBlocks) ? rules.disabledBlocks : []);
 const omissions = [rules.industries?.length?'行业':'',rules.excludeST?'历史 ST':'',
   rules.excludeLoss && !disabled.has('profit_positive') ? '历史盈亏' : ''].filter(Boolean);
 if ((rules.minProfitGrowthPct != null && !disabled.has('profit_growth')) ||
     (rules.minRevenueGrowthPct != null && !disabled.has('revenue_growth')) ||
     (rules.minRoePct != null && !disabled.has('roe'))) omissions.push('历史业绩增速/ROE');
 if(rules.minDividendYieldPct!=null&&!disabled.has('dividend_yield')) omissions.push('历史股息率');
 if(rules.minConsensusGrowthPct!=null&&!disabled.has('consensus_growth')) omissions.push('历史一致预期');
 const shapeLabels = { low: '回撤', box: '箱体振幅', price: '价格突破', vol: '放量' } as const;
 for (const key of ['low', 'box', 'price', 'vol'] as const) {
   if (disabled.has(key)) omissions.push('实盘已关闭' + shapeLabels[key] + '，历史回测仍使用该条件');
 }
 return omissions;
}

const limits = {
 initialCapital:[10_000,100_000_000],positionSizePct:[5,100],maxPositions:[1,20],stopLossPct:[1,50],
 boxLookbackDays:[5,200],maxBoxAmplitudePct:[2,100],minDrawdownFrom2YHighPct:[0,100],breakoutVolumeRatio:[.5,50],
 holdingTradingDays:[1,250],takeProfitDrawdownPct:[1,50],takeProfitTriggerPct:[1,300],
} as const;

/** Validate the page's immutable rule snapshot without looking at another active window's reported strategy. */
export function priceBacktestStrategy(value:unknown,allowPriceOnly:boolean,template:Strategy){
 if(!value||typeof value!=='object')throw Error('未收到策略规则');
 const s=value as Strategy;
 if(typeof s.id!=='string'||!s.id||s.id.length>120||typeof s.name!=='string'||!s.name||s.name.length>150||!Number.isSafeInteger(s.version)||s.version<1||s.kind!=='box_breakout')throw Error('真实日 K 目前只支持价格形态策略');
 const r=s.rules;
 if(!r||!Array.isArray(r.industries)||r.industries.some(x=>typeof x!=='string')||typeof r.excludeST!=='boolean'||typeof r.excludeLoss!=='boolean')throw Error('策略筛选条件无效');
 for(const k of ['excludeChiNext','skipLimitUpBuy'] as const)if(r[k]!==undefined&&typeof r[k]!=='boolean')throw Error('策略开关无效');
 for(const k of ['initialCapital','positionSizePct','maxPositions','stopLossPct'] as const)if(r[k]===undefined)throw Error('策略缺少资金或风控参数');
 for(const [k,[min,max]] of Object.entries(limits)){
   const v=r[k as keyof typeof limits];
   if(v!==undefined&&(typeof v!=='number'||!Number.isFinite(v)||v<min||v>max))throw Error('策略参数超出真实回测范围：'+k);
 }
 const omittedFilters=priceBacktestOmissions(r);
 if(omittedFilters.length&&!allowPriceOnly)throw Error('历史筛选数据未接入，请明确选择仅回测价格规则');
 const strategy={...template,id:s.id,name:s.name,version:s.version,rules:{...r,industries:[],excludeST:false,excludeLoss:false,
   minProfitGrowthPct:null,minRevenueGrowthPct:null,minRoePct:null,minDividendYieldPct:null,minConsensusGrowthPct:null,disabledBlocks:[]}} satisfies Strategy;
 return {strategy,omittedFilters};
}
