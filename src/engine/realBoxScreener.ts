import { STRATEGY_BLOCK_KEYS, type FinancialSnapshot, type StockInfo, type Strategy,
  type StrategyBlockKey, type StrategyRules } from '../types';
import { dailyLevels, FORMULA_VERSION } from './dailyFormula';

export type RealBoxStatus = 'breakout' | 'watching' | 'rejected' | 'insufficient';

interface RealBoxCheck {
  key: StrategyBlockKey;
  label: string;
  pass: boolean | null;
  actualText: string;
  ruleText: string;
}

export interface RealBoxScreenItem {
  stock: StockInfo;
  financial?: FinancialSnapshot | null;
  stockCode: string;
  stockName: string;
  industry: string;
  latestDate: string | null;
  latestPrice: number | null;
  changePct: number | null;
  status: RealBoxStatus;
  scopeStatus: 'eligible' | 'rejected' | 'insufficient';
  boxDays: number;
  boxStart: string | null;
  boxEnd: string | null;
  boxUpper: number | null;
  boxLower: number | null;
  boxAmplitudePct: number | null;
  distToBreakoutPct: number | null;
  drawdownFromHighPct: number | null;
  volumeRatio: number | null;
  formulaVersion: string;
  checks: RealBoxCheck[];
  summaryReason: string;
}

export interface RealBoxScreenSummary {
  items: RealBoxScreenItem[];
  counts: Record<RealBoxStatus, number>;
  funnel: { key: 'pool' | 'scope' | StrategyBlockKey; label: string; remaining: number; eliminated: number; insufficient: number }[];
}

const display = (value: number | null, unit = '') =>
  value === null ? '--' : value.toFixed(2) + unit;

function formatProfitYuan(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '--';
  if (Math.abs(value) >= 1e8) return `${(value / 1e8).toFixed(2)}亿`;
  if (Math.abs(value) >= 1e4) return `${(value / 1e4).toFixed(0)}万`;
  return `${value.toFixed(0)}元`;
}

const labels: Record<StrategyBlockKey, string> = {
  profit_positive: '归母净利润', profit_growth: '归母净利同比', revenue_growth: '营收同比', roe: '加权 ROE',
  dividend_yield: '股息率 TTM', consensus_growth: '机构一致预期',
  low: '回撤', box: '振幅', price: '突破价', vol: '量比',
};

function enabledBlocks(rules: StrategyRules, withFinancials: boolean) {
  const disabled = new Set(rules.disabledBlocks ?? []);
  const thresholds = { dividend_yield: rules.minDividendYieldPct, consensus_growth: rules.minConsensusGrowthPct, profit_growth: rules.minProfitGrowthPct, revenue_growth: rules.minRevenueGrowthPct, roe: rules.minRoePct };
  const strict = withFinancials || Object.values(thresholds).some(min => typeof min === 'number');
  return STRATEGY_BLOCK_KEYS.filter(key => {
    if (disabled.has(key)) return false;
    switch (key) {
      case 'profit_positive': return strict && rules.excludeLoss === true;
      case 'profit_growth': case 'revenue_growth': case 'roe': case 'dividend_yield': case 'consensus_growth': return typeof thresholds[key] === 'number';
      default: return true;
    }
  });
}

export function evaluateRealBoxStock(strategy: Strategy, stock: StockInfo, financial?: FinancialSnapshot | null,measured?:ReturnType<typeof measureRealBox>): RealBoxScreenItem {
  return evaluate(strategy, stock, financial, enabledBlocks(strategy.rules, financial !== undefined),measured);
}

function checkScope(rules: StrategyRules, stock: StockInfo): { status: 'rejected' | 'insufficient'; reason: string } | undefined {
  if (stock.unavailableReason) return {status:'insufficient',reason:stock.unavailableReason};
  if(rules.excludeST && stock.dailyProvider && stock.name===stock.code) return {status:'insufficient',reason:'缺少证券名称，无法核验 ST 状态'};
  if (rules.excludeST && (stock.isST || /(?:^|\*)ST/i.test(stock.name))) {
    return { status: 'rejected', reason: '已按规则排除 ST 标的' };
  }
  if (rules.excludeChiNext && (stock.board === '创业板' || /^30[01]\d{3}$/.test(stock.code))) {
    return { status: 'rejected', reason: '已按规则排除创业板' };
  }
  if (Array.isArray(rules.industries) && rules.industries.length > 0) {
    const industry = stock.industry?.trim();
    if (!industry || industry === '未知' || industry === '--') {
      return { status: 'insufficient', reason: '缺少行业归属数据，无法核验行业过滤' };
    }
    if (!rules.industries.includes(industry)) {
      return { status: 'rejected', reason: `所属行业「${industry}」不在已选行业范围内` };
    }
  }
}

export function measureRealBox(stock:StockInfo,lookback:number) {
  // 先核对原始末根，避免用停牌前的行情冒充今日行情。
  const rawLast = stock.bars.at(-1);
  const suspended = stock.isSuspendedToday || rawLast?.isSuspended || (rawLast && rawLast.volume <= 0);
  const bars = stock.bars.filter(b => !b.isSuspended && b.volume > 0 && Number.isFinite(b.close) && b.close > 0);
  const lastIdx = bars.length - 1;
  const latest = !suspended && bars[lastIdx] === rawLast ? bars[lastIdx] : undefined;
  const latestPrice = latest?.close ?? null;
  const previous = bars[lastIdx - 1];
  const changePct = latest && previous ? (latest.close - previous.close) / previous.close * 100 : null;
  const windowHigh = latest && bars.length >= 60 ? Math.max(...bars.slice(-500).map(b => b.high)) : null;
  const drawdown = latest && windowHigh !== null && Number.isFinite(windowHigh) && windowHigh > 0
    ? (windowHigh - latest.close) / windowHigh * 100 : null;

  // 箱体只用评估日前的有效交易日，区间日期也直接用于行情页标注。
  const levels = latest ? dailyLevels(bars, lastIdx, lookback) : null;
  const upper = levels?.upper ?? null;
  const lower = levels?.lower ?? null;
  const volumeRatio = levels?.volumeRatio ?? null;
  const amplitude = upper !== null && lower !== null && lower > 0 ? (upper - lower) / lower * 100 : null;
  const distance = latest && upper !== null && upper > 0 ? (upper - latest.close) / upper * 100 : null;
  return {latest,suspended,latestPrice,changePct,drawdown,levels,upper,lower,volumeRatio,amplitude,distance,barCount:bars.length};
}

function evaluate(strategy: Strategy, stock: StockInfo, financial: FinancialSnapshot | null | undefined,
  blocks: StrategyBlockKey[],measured?:ReturnType<typeof measureRealBox>): RealBoxScreenItem {
  if (financial && financial.code !== stock.code) financial = null;
  if ((!stock.industry?.trim() || ['未知','--'].includes(stock.industry.trim())) && financial?.industry) stock = { ...stock, industry: financial.industry };
  const scope = checkScope(strategy.rules, stock);
  const minDrawdown = strategy.rules.minDrawdownFrom2YHighPct ?? 30;
  const lookback = strategy.rules.boxLookbackDays ?? 50;
  const maxAmp = strategy.rules.maxBoxAmplitudePct ?? 15;
  const minVol = strategy.rules.breakoutVolumeRatio ?? 1.5;
  const {latest,suspended,latestPrice,changePct,drawdown,levels,upper,lower,volumeRatio,amplitude,distance,barCount}=measured??measureRealBox(stock,lookback);
  const low = drawdown === null ? null : drawdown >= minDrawdown;
  const box = amplitude === null ? null : amplitude <= maxAmp;
  const price = latest && upper !== null && upper > 0 ? latest.close > upper : null;
  const vol = volumeRatio === null ? null : volumeRatio >= minVol;
  const checks = blocks.map((key): RealBoxCheck => {
    const label = labels[key];
    switch (key) {
      case 'low': return { key, label, pass: low, actualText: display(drawdown, '%'), ruleText: `回撤 ≥ ${minDrawdown}%（最近500根有效日K，至少60根）` };
      case 'box': return { key, label, pass: box, actualText: display(amplitude, '%'), ruleText: `此前${lookback}日箱体振幅 ≤ ${maxAmp}%` };
      case 'price': return { key, label, pass: price, actualText: display(upper), ruleText: `收盘价 ${display(latestPrice)} > 箱体上沿 ${display(upper)}` };
      case 'vol': return { key, label, pass: vol, actualText: display(volumeRatio), ruleText: `相对此前5日均量 ≥ ${minVol}倍` };
    }
    const [value, min] = {
      profit_positive: [financial?.parentNetProfit, 0],
      profit_growth: [financial?.profitYoyPct, strategy.rules.minProfitGrowthPct],
      revenue_growth: [financial?.revenueYoyPct, strategy.rules.minRevenueGrowthPct],
      dividend_yield: [financial?.dividendYieldPct ?? stock.verifiedFundamentals?.dividendYieldPct, strategy.rules.minDividendYieldPct],
      consensus_growth: [financial?.consensusGrowthPct ?? stock.verifiedFundamentals?.consensusGrowthPct, strategy.rules.minConsensusGrowthPct],
      roe: [financial?.roePct, strategy.rules.minRoePct],
    }[key];
    const positive = key === 'profit_positive';
    const unit = positive ? '元' : '%';
    const actual = typeof value === 'number' && Number.isFinite(value) ? value : null;
    return { key, label, pass: actual === null ? null : positive ? actual > 0 : actual >= min!,
      actualText: positive ? formatProfitYuan(financial?.parentNetProfit ?? null) : display(actual, '%'),
      ruleText: `${label} ${positive ? '>' : '≥'} ${min}${unit}` };
  });
  const isTrigger = (c: RealBoxCheck) => c.key === 'price' || c.key === 'vol';
  const prerequisites = checks.filter(c => !isTrigger(c));
  const triggers = checks.filter(isTrigger);
  let status: RealBoxStatus;
  let summaryReason: string;
  if (scope) {
    status = scope.status;
    summaryReason = scope.reason;
  } else if (prerequisites.some(c => c.pass === false)) {
    status = 'rejected';
    summaryReason = '未满足：' + checks.filter(c => c.pass === false)
      .map(c => `${c.label} ${c.actualText}（要求${c.ruleText}）`)
      .join('、') + '。';
  } else if (prerequisites.some(c => c.pass === null)) {
    status = 'insufficient';
    const missing = prerequisites.filter(c => c.pass === null);
    if (missing.some(c => c.key !== 'low' && c.key !== 'box')) {
      summaryReason = missing.map(c => c.label).join('、') + '缺少有效数据。';
    } else if (suspended) summaryReason = '停牌或最新日K无成交，无法评估。';
    else if (!latest) summaryReason = '无有效的最新日K，无法评估。';
    else summaryReason = `有效日K ${barCount} 根，${checks.filter(c => c.pass === null).map(c => c.label).join('、')}缺少有效数据。`;
  } else if (triggers.every(c => c.pass === true)) {
    status = 'breakout';
    if (!checks.length) summaryReason = '当前未启用筛选条件。';
    else if (!triggers.length) summaryReason = '已通过全部前置条件。';
    else if (triggers.length === 2) summaryReason = `收盘 ${display(latestPrice)} 突破上沿 ${display(upper)}，量比 ${display(volumeRatio)} 倍。`;
    else summaryReason = '已满足触发条件：' + triggers[0].ruleText + '。';
  } else {
    status = 'watching';
    if (blocks.includes('low') && blocks.includes('box') && triggers.length === 2 && triggers.every(c => c.pass !== null)) {
      summaryReason = `回撤 ${display(drawdown, '%')}，振幅 ${display(amplitude, '%')}，距上沿 ${display(distance, '%')}，${price ? '收盘已突破' : '收盘尚未突破'}，量比 ${display(volumeRatio)} 倍（要求 ≥ ${minVol} 倍）。`;
    } else {
      summaryReason = triggers.filter(c => c.pass !== true).map(c => c.pass === null
        ? c.label + '缺少有效数据' : '等待' + c.ruleText).join('，') + '。';
    }
  }
  return {
    stock, financial, stockCode: stock.code, stockName: stock.name, industry: stock.industry,
    latestDate: latest?.date ?? null, latestPrice, changePct, status, scopeStatus: scope?.status ?? 'eligible', boxDays: lookback,
    boxStart: levels?.start ?? null, boxEnd: levels?.end ?? null, boxUpper: upper, boxLower: lower,
    boxAmplitudePct: amplitude, distToBreakoutPct: distance, drawdownFromHighPct: drawdown,
    volumeRatio, formulaVersion: FORMULA_VERSION, checks, summaryReason,
  };
}

const statusOrder: Record<RealBoxStatus, number> = { breakout: 0, watching: 1, rejected: 2, insufficient: 3 };
const passed = (item: RealBoxScreenItem) => item.checks.filter(c => c.pass === true).length;

export function screenRealBoxStocks(strategy: Strategy, stocks: readonly StockInfo[],
  financialsByCode?: Readonly<Record<string, FinancialSnapshot | null>>): RealBoxScreenSummary {
  const blocks = enabledBlocks(strategy.rules, financialsByCode !== undefined);
  const items = stocks.map(stock => evaluate(strategy, stock,
    financialsByCode === undefined ? undefined : financialsByCode[stock.code] ?? null, blocks));
  return summarizeRealBoxItems(strategy, items, financialsByCode !== undefined);
}
export function summarizeRealBoxItems(strategy:Strategy,items:RealBoxScreenItem[],withFinancials=true):RealBoxScreenSummary {
  const blocks=enabledBlocks(strategy.rules,withFinancials);
  const funnel: RealBoxScreenSummary['funnel'] = [
    { key: 'pool', label: '候选池', remaining: items.length, eliminated: 0, insufficient: 0 },
  ];
  let survivors = items.filter(item => item.scopeStatus === 'eligible');
  if (survivors.length < items.length) {
    const insufficient = items.filter(item => item.scopeStatus === 'insufficient').length;
    funnel.push({ key: 'scope', label: '交易范围', remaining: survivors.length,
      eliminated: items.length - survivors.length - insufficient, insufficient });
  }
  blocks.forEach((key, index) => {
    let insufficient = 0;
    const next = survivors.filter(item => {
      const pass = item.checks[index].pass;
      if (pass === null) insufficient++;
      return pass === true;
    });
    funnel.push({ key, label: labels[key], remaining: next.length,
      eliminated: survivors.length - next.length - insufficient, insufficient });
    survivors = next;
  });
  const counts = { breakout: 0, watching: 0, rejected: 0, insufficient: 0 };
  for (const item of items) counts[item.status]++;
  items.sort((a, b) => {
    if (a.status !== b.status) return statusOrder[a.status] - statusOrder[b.status];
    if (a.status === 'breakout' && blocks.includes('vol')) return (b.volumeRatio ?? -Infinity) - (a.volumeRatio ?? -Infinity);
    if (a.status === 'watching' && blocks.includes('price')) return (a.distToBreakoutPct ?? Infinity) - (b.distToBreakoutPct ?? Infinity);
    if (a.status === 'rejected') return passed(b) - passed(a) ||
      (b.drawdownFromHighPct ?? -Infinity) - (a.drawdownFromHighPct ?? -Infinity);
    return 0;
  });
  return { items, counts, funnel };
}
