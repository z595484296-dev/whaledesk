import { describe, expect, it } from 'vitest';
import { INITIAL_STRATEGIES } from '../data/initialState';
import type { FinancialSnapshot, KlineBar, StockInfo, StrategyRules } from '../types';
import { priceBacktestOmissions, priceBacktestStrategy } from './backtestRequest';
import { dailyLevels, FORMULA_VERSION } from './dailyFormula';
import { evaluateRealBoxStock, screenRealBoxStocks } from './realBoxScreener';

const original = INITIAL_STRATEGIES.find(s => s.kind === 'box_breakout')!;
const strategy = { ...original, rules: { ...original.rules, boxLookbackDays: 50,
  minDrawdownFrom2YHighPct: 30, maxBoxAmplitudePct: 15, breakoutVolumeRatio: 1.5, minDividendYieldPct: undefined } };

function withRules(patch: Partial<StrategyRules>) {
  return { ...strategy, rules: { ...strategy.rules, ...patch } };
}
function report(code: string, patch: Partial<FinancialSnapshot> = {}): FinancialSnapshot {
  return { code, name: code, source: 'eastmoney', reportDate: '2026-09-30', reportLabel: '2026Q3',
    noticeDate: '2026-10-15', parentNetProfit: 400_000_000, profitYoyPct: 10, revenueYoyPct: 6, roePct: 8, ...patch };
}

function stock(code: string, close = 10.5, volume = 200, peak = 20, length = 70): StockInfo {
  const bars: KlineBar[] = Array.from({ length }, (_, i) => {
    const price = i === length - 1 ? close : 10;
    return {
      date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10),
      open: price, high: i === 0 ? peak : Math.max(10.2, price), low: Math.min(9.8, price),
      close: price, volume: i === length - 1 ? volume : 100, amount: price * (i === length - 1 ? volume : 100), adjFactor: 1,
    };
  });
  return { code, name: code, pinyin: '', exchange: 'SH', board: '主板', industry: '银行', concepts: [],
    isST: false, isLossMaking: false, isSuspendedToday: false, peTtm: null, pb: null, dividendYield: null,
    revenueGrowth: null, profitGrowth: null, consensusProfitGrowth: null, twoYearHigh: 999,
    marketCapBillion: 1, turnoverRate: null, bars, intraday: [], filings: [] };
}

describe('真实日K箱体筛选', () => {
  it('四项通过才算放量突破，箱体、量比与公式完全一致', () => {
    const s = stock('600001');
    const levels = dailyLevels(s.bars, s.bars.length - 1, 50)!;
    const item = evaluateRealBoxStock(strategy, s);
    expect(item.stock).toBe(s);
    expect(item).toMatchObject({ status: 'breakout', boxUpper: levels.upper, boxLower: levels.lower,
      volumeRatio: levels.volumeRatio, boxStart: levels.start, boxEnd: levels.end, formulaVersion: FORMULA_VERSION });
    expect(item.checks.map(c => c.pass)).toEqual([true, true, true, true]);
  });

  it('收盘持平上沿或越过上沿但未放量，均为低位蓄势', () => {
    for (const [close, volume, price, vol] of [[10.2, 150, false, true], [10.5, 149, true, false]] as const) {
      const item = evaluateRealBoxStock(strategy, stock('600002', close, volume));
      expect(item.status).toBe('watching');
      expect(item.checks.map(c => c.pass)).toEqual([true, true, price, vol]);
    }
  });

  it('高位股仅回撤百分之二，列明实际回撤及门槛', () => {
    const item = evaluateRealBoxStock(strategy, stock('600003', 9.996, 200, 10.2));
    expect(item.status).toBe('rejected');
    expect(item.checks.find(c => c.key === 'low')?.pass).toBe(false);
    expect(item.summaryReason).toMatch(/未满足.*回撤 2\.00%.*30%/);
  });

  it('停牌、零成交、空序列及无效末根均不回退到旧价', () => {
    const s = stock('600004');
    const last = s.bars.at(-1)!;
    for (const sample of [{ ...s, isSuspendedToday: true }, { ...s, bars: [] },
      ...[{ isSuspended: true }, { volume: 0 }, { close: NaN }].map(patch => ({
        ...s, bars: [...s.bars.slice(0, -1), { ...last, ...patch }],
      }))]) {
      const item = evaluateRealBoxStock(strategy, sample);
      expect(item).toMatchObject({ status: 'insufficient', latestDate: null, latestPrice: null, changePct: null,
        boxUpper: null, boxLower: null, distToBreakoutPct: null, volumeRatio: null, boxAmplitudePct: null, drawdownFromHighPct: null });
      expect(item.checks.map(c => c.pass)).toEqual([null, null, null, null]);
    }
  });

  it('历史不足时只显示可计算项，箱体窗口不包含当日', () => {
    const short = evaluateRealBoxStock(strategy, stock('600005', 10.5, 200, 20, 50));
    expect(short).toMatchObject({ status: 'insufficient', volumeRatio: 2, boxUpper: null, drawdownFromHighPct: null });
    expect(short.checks.map(c => c.pass)).toEqual([null, null, null, true]);
    expect(evaluateRealBoxStock(strategy, stock('600005', 10.5, 200, 20, 1)).changePct).toBeNull();
  });

  it('箱体过宽即淘汰，修改窗口后按新规则重算', () => {
    const s = stock('600007');
    s.bars[25].low = 8;
    const wide = evaluateRealBoxStock(strategy, s);
    expect(wide.status).toBe('rejected');
    expect(wide.checks.map(c => c.pass)).toEqual([true, false, true, true]);
    expect(wide.summaryReason).toContain('振幅 27.50%');
    const shorter = { ...strategy, rules: { ...strategy.rules, boxLookbackDays: 30 } };
    expect(evaluateRealBoxStock(shorter, s)).toMatchObject({ status: 'breakout', boxDays: 30, boxLower: 9.8 });
  });

  it('近五百根窗口忽略早年高点和无效交易日，涨跌幅取前一有效收盘', () => {
    const s = stock('600006', 10.5, 200, 99, 502);
    const invalid = { ...s.bars.at(-2)!, close: NaN, high: 1000 };
    s.bars.splice(-1, 0, invalid, { ...invalid, close: 1000, isSuspended: true });
    const item = evaluateRealBoxStock(strategy, s);
    expect(item).toMatchObject({ status: 'rejected', drawdownFromHighPct: 0, boxUpper: 10.2, changePct: 5 });
  });

  it('按分档、突破量比、蓄势距离、未满足项的通过数和回撤排序', () => {
    const samples = [
      stock('弱突破'), stock('远蓄势', 9.9), stock('低回撤', 10.5, 200, 11),
      stock('无历史', 10, 100, 20, 1), stock('强突破', 10.5, 300), stock('近蓄势', 10.1),
      stock('高回撤', 10.5, 200, 12), stock('少通过', 10, 100, 13),
    ];
    const result = screenRealBoxStocks(strategy, samples);
    expect(result.items.map(i => i.stockCode)).toEqual(['强突破', '弱突破', '近蓄势', '远蓄势', '高回撤', '低回撤', '少通过', '无历史']);
    expect(result.counts).toEqual({ breakout: 2, watching: 2, rejected: 3, insufficient: 1 });
  });

  it('形态全部通过但净利同比大跌时淘汰，关闭净利增速积木后通过', () => {
    const s = stock('600011');
    const financial = report(s.code, { profitYoyPct: -70 });
    const item = evaluateRealBoxStock(withRules({ minProfitGrowthPct: 0 }), s, financial);
    expect(item).toMatchObject({ status: 'rejected', financial });
    expect(item.summaryReason).toContain('归母净利同比 -70.00%');
    expect(item.checks.find(c => c.key === 'low')?.pass).toBe(true);
    const off = evaluateRealBoxStock(withRules({ minProfitGrowthPct: 0, disabledBlocks: ['profit_growth'] }), s, financial);
    expect(off.status).toBe('breakout');
    expect(off.checks.some(c => c.key === 'profit_growth')).toBe(false);
  });

  it('不传财报时兼容旧调用，空映射、错股或已启用门槛的缺值均为数据不足', () => {
    const s = stock('600011');
    expect(evaluateRealBoxStock(strategy, s).status).toBe('breakout');
    expect(screenRealBoxStocks(strategy, [s], {}).items[0]).toMatchObject({ status: 'insufficient', financial: null });
    expect(evaluateRealBoxStock(strategy, s, report('600900')).status).toBe('insufficient');
    const growth = withRules({ excludeLoss: false, minRevenueGrowthPct: 0 });
    for (const f of [undefined, report(s.code, { revenueYoyPct: null })]) {
      const item = evaluateRealBoxStock(growth, s, f);
      expect(item.status).toBe('insufficient');
      expect(item.checks[0]).toMatchObject({ key: 'revenue_growth', pass: null, actualText: '--' });
    }
    expect(evaluateRealBoxStock(growth, s, report(s.code, { revenueYoyPct: 0 })).status).toBe('breakout');
    expect(evaluateRealBoxStock(strategy, s, report(s.code, { parentNetProfit: 0 })).status).toBe('rejected');
  });

  it('量比、回撤和价格突破可分别关闭，关闭全部触发项后仅检查前置条件', () => {
    const quiet = stock('600011', 10.5, 100);
    expect(evaluateRealBoxStock(withRules({ disabledBlocks: ['vol'] }), quiet).status).toBe('breakout');
    const high = stock('600900', 10.5, 200, 11);
    expect(evaluateRealBoxStock(withRules({ disabledBlocks: ['low'] }), high).status).toBe('breakout');
    const flat = stock('600886', 10, 100);
    const off = evaluateRealBoxStock(withRules({ disabledBlocks: ['price', 'vol'] }), flat);
    expect(off.status).toBe('breakout');
    expect(off.checks.map(c => c.key)).toEqual(['low', 'box']);
    const onlyVol = withRules({ disabledBlocks: ['low', 'box', 'price'] });
    expect(evaluateRealBoxStock(onlyVol, stock('600023', 10, 200, 20, 1)).status).toBe('watching');
  });

  it('逐关只统计上一关通过者，逐项守恒，明确失败优先于缺数', () => {
    const strict = withRules({ minProfitGrowthPct: 10, minRevenueGrowthPct: 6, minRoePct: 8 });
    const samples = [stock('600011'), stock('600900'), stock('600886'), stock('600023'),
      stock('600660', 10), stock('600887', 10.5, 100), stock('600036', 10.5, 200, 11)];
    const reports = Object.fromEntries(samples.slice(1).map(s => [s.code, report(s.code)]));
    reports['600900'].profitYoyPct = -10;
    reports['600886'].revenueYoyPct = null;
    reports['600886'].roePct = 7;
    const { funnel, items, counts } = screenRealBoxStocks(strict, samples, reports);
    expect(items.find(s => s.stockCode === '600886')?.status).toBe('rejected');
    expect(counts).toEqual({ breakout: 1, watching: 2, rejected: 3, insufficient: 1 });
    expect(funnel.map(({ key, remaining, eliminated, insufficient }) => [key, remaining, eliminated, insufficient]))
      .toEqual([['pool', 7, 0, 0], ['profit_positive', 6, 0, 1], ['profit_growth', 5, 1, 0],
        ['revenue_growth', 4, 0, 1], ['roe', 4, 0, 0], ['low', 3, 1, 0], ['box', 3, 0, 0],
        ['price', 2, 1, 0], ['vol', 1, 1, 0]]);
    funnel.slice(1).forEach((step, i) =>
      expect(step.remaining + step.eliminated + step.insufficient).toBe(funnel[i].remaining));
    expect(screenRealBoxStocks(strict, [], {}).funnel.map(s => s.key)).toEqual(funnel.map(s => s.key));
  });

  it('价格回测记录跳过的财报条件和形态开关，隔离最新季报门槛', () => {
    const live = withRules({ industries: [], excludeST: false, minRoePct: 0, disabledBlocks: ['profit_positive', 'vol'] });
    expect(priceBacktestOmissions(live.rules)).toEqual(['历史业绩增速/ROE', '实盘已关闭放量，历史回测仍使用该条件']);
    expect(() => priceBacktestStrategy(live, false, original)).toThrow();
    expect(priceBacktestStrategy(live, true, original).strategy.rules).toMatchObject({ minRoePct: null, disabledBlocks: [] });
  });

  it('范围过滤核对 ST 名称、标记、创业板代码与板块，并保留形态检查', () => {
    const scoped = withRules({ excludeST: true, excludeChiNext: true });
    for (const patch of [{ isST: true }, { name: '*ST测试' }, { name: 'st测试' },
      { board: '创业板' as const }, { code: '300001' }, { code: '301001' }]) {
      const sample = { ...stock('600011'), ...patch };
      const item = evaluateRealBoxStock(scoped, sample);
      expect(item.status).toBe('rejected');
      expect(item.summaryReason).toContain('已按规则排除' + ('board' in patch || 'code' in patch ? '创业板' : ' ST 标的'));
      expect(item.checks.map(c => c.pass)).toEqual([true, true, true, true]);
      expect(evaluateRealBoxStock(withRules({ excludeST: false, excludeChiNext: false }), sample).status).toBe('breakout');
    }
  });

  it('按行业归属区分淘汰与缺数，只有范围内的标的进入形态漏斗', () => {
    const samples = ['银行', '电力', '未知', '--', ' '].map((industry, i) => ({ ...stock(String(i)), industry }));
    const result = screenRealBoxStocks(withRules({ industries: ['银行'] }), samples);
    expect(result.counts).toEqual({ breakout: 1, watching: 0, rejected: 1, insufficient: 3 });
    expect(result.items[1].summaryReason).toContain('所属行业「电力」不在已选行业范围内');
    expect(result.items.slice(2).every(i => i.summaryReason.includes('缺少行业归属数据，无法核验行业过滤'))).toBe(true);
    expect(result.funnel[1]).toMatchObject({ key: 'scope', remaining: 1, eliminated: 1, insufficient: 3 });
    expect(result.funnel.slice(2).every(step => step.remaining === 1)).toBe(true);
    expect(screenRealBoxStocks(withRules({ industries: [] }), samples).counts.breakout).toBe(5);
  });

  it('规则提案裁剪门槛、代码和积木，保留合法的零阈值', async () => {
    const { clampStrategyRules } = await import('../store/useWorkbenchStore');
    const rules = clampStrategyRules({ ...strategy.rules, poolPreset: 'custom', customPoolCodes: [' 000333', '000333', '830001'],
      disabledBlocks: ['vol', 'vol'], minProfitGrowthPct: -105, minRevenueGrowthPct: 1200, minRoePct: 0 });
    expect(rules).toMatchObject({ poolPreset: 'custom', customPoolCodes: ['000333'], disabledBlocks: ['vol'],
      minProfitGrowthPct: -100, minRevenueGrowthPct: 1000, minRoePct: 0 });
    expect(clampStrategyRules({ ...rules, minDrawdownFrom2YHighPct: 0 }).minDrawdownFrom2YHighPct).toBe(0);
    expect(clampStrategyRules({ ...rules, minDrawdownFrom2YHighPct: NaN }).minDrawdownFrom2YHighPct).toBe(30);
    const invalid = clampStrategyRules({ ...rules, ...JSON.parse('{"poolPreset":"unknown","disabledBlocks":["invalid"]}'),
      minRoePct: NaN, minProfitGrowthPct: null, minRevenueGrowthPct: undefined });
    expect(invalid).toMatchObject({ poolPreset: undefined, disabledBlocks: [], minRoePct: null,
      minProfitGrowthPct: null, minRevenueGrowthPct: undefined });
  });
});

it('股息和一致预期积木只在指定门槛时生效，关联行业须与股票匹配',()=>{
  const s={...stock('600011'),industry:''};
  const rules=withRules({industries:['电力'],minDividendYieldPct:4,minConsensusGrowthPct:15});
  const f=report(s.code,{industry:'电力',dividendYieldPct:4,consensusGrowthPct:15});
  expect(evaluateRealBoxStock(rules,s,f)).toMatchObject({industry:'电力',status:'breakout'});
  const missing=screenRealBoxStocks(rules,[s],{[s.code]:{...f,consensusGrowthPct:null}});
  expect(missing.counts.insufficient).toBe(1);
  expect(missing.funnel.find(r=>r.key==='consensus_growth')?.insufficient).toBe(1);
  expect(evaluateRealBoxStock(rules,s,{...f,dividendYieldPct:0}).summaryReason).toContain('股息率 TTM');
  expect(evaluateRealBoxStock(rules,s,{...f,code:'600900'}).scopeStatus).toBe('insufficient');
});

it('旧档案的展示字段不能替代已经核验的分红或预测',()=>{
  const s={...stock('600011'),dividendYield:99,consensusProfitGrowth:99};
  const rules=withRules({excludeLoss:false,minDividendYieldPct:1,minConsensusGrowthPct:1});
  expect(evaluateRealBoxStock(rules,s).status).toBe('insufficient');
  expect(evaluateRealBoxStock(rules,{...s,verifiedFundamentals:{dividendYieldPct:2,consensusGrowthPct:5}}).status).toBe('breakout');
});
