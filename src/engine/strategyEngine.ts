import type { RealQuoteMark } from './realSimulation';
import {MA,EMA,dailyLevels} from './dailyFormula';
import { HS300_SERIES, LATEST_TRADE_DATE, STOCK_MAP, TRADING_DATES } from '../data/aSharesData';
import type {
  AdjustMode,
  ArchivedLedgerSnapshot,
  BacktestRangeKey,
  BacktestResult,
  BacktestTrade,
  ChartPeriod,
  KlineAnnotation,
  KlineBar,
  ScreenHit,
  SignalItem,
  SimOrder,
  SimPosition,
  StockFiling,
  StockInfo,
  Strategy,
  StrategyLedger,
  StrategyRules,
} from '../types';

let uniqueSeq = 0;
function nextUid(prefix: string): string {
  uniqueSeq += 1;
  return `${prefix}-${Date.now()}-${uniqueSeq}`;
}

/** A 股买入佣金（万 2.5，最低 5 元） */
export function calcBuyFee(amount: number, enableFees: boolean): number {
  if (!enableFees || amount <= 0) return 0;
  return Number(Math.max(5, amount * 0.00025).toFixed(2));
}

/** A 股卖出费用（佣金万 2.5 最低 5 元 + 印花税万 5） */
export function calcSellFee(amount: number, enableFees: boolean): number {
  if (!enableFees || amount <= 0) return 0;
  const commission = Math.max(5, amount * 0.00025);
  const stampDuty = amount * 0.0005;
  return Number((commission + stampDuty).toFixed(2));
}

/** 按单股目标预算与可用现金反算可买 100 股整数倍（严格预留手续费，严禁现金变负） */
export function calcAffordableShares(budget: number, price: number, enableFees: boolean): number {
  if (budget <= 0 || price <= 0) return 0;
  let shares = Math.floor(budget / price / 100) * 100;
  while (shares >= 100) {
    const amount = shares * price;
    const fee = calcBuyFee(amount, enableFees);
    if (amount + fee <= budget + 1e-6) {
      return shares;
    }
    shares -= 100;
  }
  return 0;
}

/** 获取指定日期的 ISO 自然周键（YYYY-Www），杜绝节假日周 K 错位 */
function getIsoWeekKey(dateStr: string): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr.slice(0, 7);
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

/** 按复权方式转换 K 线价格 */
export function applyAdjustMode(bars: KlineBar[], adjustMode: AdjustMode): KlineBar[] {
  if (adjustMode === 'qfq') return bars;
  return bars.map((b) => {
    const factor = b.adjFactor || 1;
    if (factor === 1) return b;
    return {
      ...b,
      open: Number((b.open / factor).toFixed(2)),
      high: Number((b.high / factor).toFixed(2)),
      low: Number((b.low / factor).toFixed(2)),
      close: Number((b.close / factor).toFixed(2)),
    };
  });
}

/** 按指定日期将价格在前复权与不复权间双向转换（保障 AI 箱体标注切换复权不错位） */
export function convertPriceByAdjust(
  price: number,
  adjFactor: number,
  fromMode: AdjustMode,
  toMode: AdjustMode,
): number {
  if (fromMode === toMode || !adjFactor || adjFactor === 1) return Number(price.toFixed(2));
  if (fromMode === 'qfq' && toMode === 'none') {
    return Number((price / adjFactor).toFixed(2));
  }
  return Number((price * adjFactor).toFixed(2));
}

/** 聚合不同周期 K 线（日K / ISO自然周K / 自然月K / 60m） */
export function aggregateBars(bars: KlineBar[], period: ChartPeriod, adjustMode: AdjustMode): KlineBar[] {
  const adjusted = applyAdjustMode(bars, adjustMode);
  if (period === 'day' || period === 'intraday') return adjusted;

  if (period === 'week' || period === 'month') {
    const grouped: KlineBar[] = [];
    let currentKey = '';
    let bucket: KlineBar[] = [];

    const flush = () => {
      if (bucket.length === 0) return;
      const first = bucket[0];
      const last = bucket[bucket.length - 1];
      grouped.push({
        date: last.date,
        open: first.open,
        high: Math.max(...bucket.map((b) => b.high)),
        low: Math.min(...bucket.map((b) => b.low)),
        close: last.close,
        volume: bucket.reduce((acc, b) => acc + b.volume, 0),
        amount: bucket.reduce((acc, b) => acc + b.amount, 0),
        adjFactor: last.adjFactor,
        isLimitUp: last.isLimitUp,
        isLimitDown: last.isLimitDown,
        isSuspended: bucket.every((b) => b.isSuspended),
      });
    };

    for (const bar of adjusted) {
      const key = period === 'week' ? getIsoWeekKey(bar.date) : bar.date.slice(0, 7);
      if (key !== currentKey) {
        flush();
        currentKey = key;
        bucket = [bar];
      } else {
        bucket.push(bar);
      }
    }
    flush();
    return grouped;
  }

  // 60m：由最近 40 个交易日派生每日 4 根 60 分钟 K 线（一字板/停牌严格保持水平，不造假波动）
  const recent = adjusted.slice(-40);
  const hourly: KlineBar[] = [];
  const slots = ['10:30', '11:30', '14:00', '15:00'];
  for (const bar of recent) {
    const isFlatLock = bar.isSuspended || bar.isLimitUp || bar.isLimitDown || bar.high === bar.low;
    if (isFlatLock) {
      for (let s = 0; s < 4; s += 1) {
        hourly.push({
          date: `${bar.date} ${slots[s]}`,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.isSuspended ? 0 : Math.round(bar.volume / 4),
          amount: bar.isSuspended ? 0 : Math.round(bar.amount / 4),
          adjFactor: bar.adjFactor,
          isLimitUp: bar.isLimitUp,
          isLimitDown: bar.isLimitDown,
          isSuspended: bar.isSuspended,
        });
      }
      continue;
    }

    const diff = bar.close - bar.open;
    const range = Math.max(0.01, bar.high - bar.low);
    for (let s = 0; s < 4; s += 1) {
      const o = s === 0 ? bar.open : Number((bar.open + (diff * s) / 4).toFixed(2));
      const c = s === 3 ? bar.close : Number((bar.open + (diff * (s + 1)) / 4).toFixed(2));
      const h = s === 2 ? bar.high : Number(Math.min(bar.high, Math.max(o, c) + range * 0.14).toFixed(2));
      const l = s === 1 ? bar.low : Number(Math.max(bar.low, Math.min(o, c) - range * 0.14).toFixed(2));
      hourly.push({
        date: `${bar.date} ${slots[s]}`,
        open: o,
        high: h,
        low: l,
        close: c,
        volume: Math.round(bar.volume * (s === 0 || s === 3 ? 0.3 : 0.2)),
        amount: Math.round(bar.amount * (s === 0 || s === 3 ? 0.3 : 0.2)),
        adjFactor: bar.adjFactor,
        isLimitUp: false,
        isLimitDown: false,
        isSuspended: false,
      });
    }
  }
  return hourly;
}

/** 计算简单移动平均线 MA */
export function calcMA(bars: KlineBar[], period: number): (number | null)[] {
  return MA(bars.map(b=>b.close),period).map(v=>v===null?null:Number(v.toFixed(2)));
}

/** 计算布林带 BOLL (20, 2) */
export function calcBOLL(bars: KlineBar[], period = 20, k = 2): { mid: (number | null)[]; upper: (number | null)[]; lower: (number | null)[] } {
  const mid = calcMA(bars, period);
  const upper: (number | null)[] = [];
  const lower: (number | null)[] = [];
  for (let i = 0; i < bars.length; i += 1) {
    const m = mid[i];
    if (m === null) {
      upper.push(null);
      lower.push(null);
      continue;
    }
    let variance = 0;
    for (let j = i - period + 1; j <= i; j += 1) {
      variance += (bars[j].close - m) ** 2;
    }
    const std = Math.sqrt(variance / period);
    upper.push(Number((m + k * std).toFixed(2)));
    lower.push(Number((m - k * std).toFixed(2)));
  }
  return { mid, upper, lower };
}

/** 计算 MACD (12, 26, 9) */
export function calcMACD(bars: KlineBar[]): { dif: number[]; dea: number[]; hist: number[] } {
  const dif: number[] = [];
  const dea: number[] = [];
  const hist: number[] = [];
  const closes=bars.map(b=>b.close),fast=EMA(closes,12),slow=EMA(closes,26);
  const diff=fast.map((v,i)=>v!-slow[i]!),signal=EMA(diff,9);
  for(let i=0;i<bars.length;i++){
    const d=diff[i],deaVal=signal[i]!;
    dif.push(Number(d.toFixed(3)));
    dea.push(Number(deaVal.toFixed(3)));
    hist.push(Number(((d - deaVal) * 2).toFixed(3)));
  }
  return { dif, dea, hist };
}

/** 计算 KDJ (9, 3, 3) */
export function calcKDJ(bars: KlineBar[], n = 9): { k: number[]; d: number[]; j: number[] } {
  const kArr: number[] = [];
  const dArr: number[] = [];
  const jArr: number[] = [];
  let kVal = 50;
  let dVal = 50;

  for (let i = 0; i < bars.length; i += 1) {
    const start = Math.max(0, i - n + 1);
    let highest = -Infinity;
    let lowest = Infinity;
    for (let m = start; m <= i; m += 1) {
      if (bars[m].high > highest) highest = bars[m].high;
      if (bars[m].low < lowest) lowest = bars[m].low;
    }
    const rsv = highest === lowest ? 50 : ((bars[i].close - lowest) / (highest - lowest)) * 100;
    kVal = (2 / 3) * kVal + (1 / 3) * rsv;
    dVal = (2 / 3) * dVal + (1 / 3) * kVal;
    const jVal = 3 * kVal - 2 * dVal;
    kArr.push(Number(kVal.toFixed(1)));
    dArr.push(Number(dVal.toFixed(1)));
    jArr.push(Number(jVal.toFixed(1)));
  }
  return { k: kArr, d: dArr, j: jArr };
}

/** 获取股票最新行情快照（停牌日所有当日指标严格为 null，UI 统一渲染 --） */
export interface StockQuoteSnapshot {
  latestPrice: number | null;
  prevClose: number;
  openPrice: number | null;
  highPrice: number | null;
  lowPrice: number | null;
  change: number | null;
  changePct: number | null;
  volume: number | null;
  amount: number | null;
  volumeRatio: number | null;
  drawdownFrom2YHighPct: number | null;
}

export function getStockQuote(stock: StockInfo): StockQuoteSnapshot {
  const last = stock.bars[stock.bars.length - 1];
  const prev = stock.bars[stock.bars.length - 2] ?? last;
  if (stock.isSuspendedToday || last.isSuspended) {
    return {
      latestPrice: null,
      prevClose: prev.close,
      openPrice: null,
      highPrice: null,
      lowPrice: null,
      change: null,
      changePct: null,
      volume: null,
      amount: null,
      volumeRatio: null,
      drawdownFrom2YHighPct: null,
    };
  }
  const change = Number((last.close - prev.close).toFixed(2));
  const changePct = Number(((change / prev.close) * 100).toFixed(2));
  const rawRatio=dailyLevels(stock.bars,stock.bars.length-1,5)?.volumeRatio;
  const volumeRatio=rawRatio==null?null:Number(rawRatio.toFixed(2));
  // 与 evaluateBoxAtIndex 统一使用历史 K 线序列滚动最高价口径，保证选股/报价/回测 100% 同口径
  const peakHigh = Math.max(...stock.bars.map((b) => b.high));
  const drawdownFrom2YHighPct = Number((((peakHigh - last.close) / Math.max(0.01, peakHigh)) * 100).toFixed(1));
  return {
    latestPrice: last.close,
    prevClose: prev.close,
    openPrice: last.open,
    highPrice: last.high,
    lowPrice: last.low,
    change,
    changePct,
    volume: last.volume,
    amount: last.amount,
    volumeRatio,
    drawdownFrom2YHighPct,
  };
}

/**
 * 识别低位横盘箱体（严格基于前复权历史数据，排除当日以防未来函数；校验合法天数）
 */
export interface BoxDetectionResult {
  startDate: string;
  endDate: string;
  lookbackDays: number;
  upperPrice: number;
  lowerPrice: number;
  amplitudePct: number;
  isBreakoutToday: boolean;
  distToBreakoutPct: number; // 正值代表还差多少突破上沿，负值代表已突破上沿幅度
  volumeRatio: number;
}

export function detectConsolidationBox(bars: KlineBar[], lookbackDays = 50): BoxDetectionResult | null {
  const safeDays = Math.max(5, Math.min(200, Math.round(lookbackDays)));
  const i=bars.length-1;
  return boxFromLevels(bars[i],safeDays,dailyLevels(bars,i,safeDays));
}
function boxFromLevels(lastBar:KlineBar,safeDays:number,f:ReturnType<typeof dailyLevels>): BoxDetectionResult|null {
  if(!f||!f.start||!f.end||f.upper==null||f.lower==null||f.lower<=0||f.volumeRatio==null)return null;
  const upperPrice=f.upper, lowerPrice=f.lower, volumeRatio=f.volumeRatio;
  const amplitudePct=Number((((upperPrice-lowerPrice)/lowerPrice)*100).toFixed(2));
  const distToBreakoutPct = Number((((upperPrice - lastBar.close) / upperPrice) * 100).toFixed(2));
  const isBreakoutToday = lastBar.close > upperPrice;

  return {
    startDate: f.start,
    endDate: f.end,
    lookbackDays: safeDays,
    upperPrice,
    lowerPrice,
    amplitudePct,
    isBreakoutToday,
    distToBreakoutPct,
    volumeRatio,
  };
}

/** 统一校验单只股票是否符合基础选股池过滤条件 */
function passUniverseFilter(stock: StockInfo, rules: StrategyRules): boolean {
  if (rules.excludeST && stock.isST) return false;
  if (rules.excludeLoss && stock.isLossMaking) return false;
  if (rules.excludeChiNext && stock.board === '创业板') return false;
  if (rules.industries.length > 0 && !rules.industries.includes(stock.industry)) return false;
  return true;
}

/**
 * 统一事实源：判定某份公告是否满足“业绩超预期”规则（选股、回测、模拟盘 100% 共用）
 */
export interface FilingMatchEvaluation {
  matched: boolean;
  surprisePct: number | null;
  reason: string;
}

export function evaluateEarningsFiling(filing: StockFiling, rules: StrategyRules): FilingMatchEvaluation {
  if (filing.type !== '年报' && filing.type !== '业绩快报') {
    return { matched: false, surprisePct: null, reason: '非年报或业绩快报' };
  }
  const actual = filing.actualProfitGrowth;
  const consensus = filing.consensusProfitGrowth;
  const minSurprise = rules.minSurprisePct ?? 10;

  if (actual !== undefined && consensus !== null && consensus !== undefined) {
    const surprise = Number((actual - consensus).toFixed(1));
    if (surprise >= minSurprise) {
      return {
        matched: true,
        surprisePct: surprise,
        reason: `实际净利同比 +${actual}%，超一致预期(+${consensus}%)达 +${surprise}pct`,
      };
    }
    return { matched: false, surprisePct: surprise, reason: '超预期幅度未达门槛' };
  }

  if (rules.missingConsensusPolicy === 'use_forecast_or_yoy' && actual !== undefined) {
    const fallbackThreshold = rules.fallbackMinYoyPct ?? 30;
    const passForecast = filing.forecastUpperGrowth !== undefined ? actual > filing.forecastUpperGrowth : false;
    if (actual >= fallbackThreshold || passForecast) {
      return {
        matched: true,
        surprisePct: null,
        reason: `无一致预期覆盖，按兜底规则触发（实际净利同比 +${actual}%）`,
      };
    }
  }
  return { matched: false, surprisePct: null, reason: '缺少一致预期覆盖（已自动过滤）' };
}

/**
 * 统一事实源：在历史或当日索引 `idx` 判定是否满足“低位横盘放量突破”（零暗箱篡改参数、无未来函数）
 */
interface BoxBreakoutEvaluation {
  matched: boolean;
  box: BoxDetectionResult | null;
  drawdownPct: number;
  isNearTop: boolean;
  isBreakoutWithVolume: boolean;
}

function evaluateBoxAtIndex(stock: StockInfo, idx: number, rules: StrategyRules,levels=dailyLevels(stock.bars,idx,Math.max(5,Math.min(200,Math.round(rules.boxLookbackDays??50))))): BoxBreakoutEvaluation {
  const lookback = Math.max(5, Math.min(200, Math.round(rules.boxLookbackDays ?? 50)));
  const maxAmp = Math.max(2, rules.maxBoxAmplitudePct ?? 15);
  const minDrawdown = Math.max(0, rules.minDrawdownFrom2YHighPct ?? 30);
  const minVolRatio = Math.max(0.5, rules.breakoutVolumeRatio ?? 1.5);

  if (idx < lookback) {
    return { matched: false, box: null, drawdownPct: 0, isNearTop: false, isBreakoutWithVolume: false };
  }
  const bar = stock.bars[idx];
  if (bar.isSuspended) {
    return { matched: false, box: null, drawdownPct: 0, isNearTop: false, isBreakoutWithVolume: false };
  }

  const box = boxFromLevels(bar,lookback,levels);
  if (!box) {
    return { matched: false, box: null, drawdownPct: 0, isNearTop: false, isBreakoutWithVolume: false };
  }

  // 严格 Point-in-Time：仅取截至 idx 的历史窗口最高价（绝不泄漏 idx 之后的价格）
  const historyStart = Math.max(0, idx - 500);
  let rollingPeak = 0;
  for (let k = historyStart; k <= idx; k += 1) {
    if (stock.bars[k].high > rollingPeak) rollingPeak = stock.bars[k].high;
  }
  const drawdownPct = Number((((rollingPeak - bar.close) / Math.max(0.01, rollingPeak)) * 100).toFixed(1));
  const passBox = box.amplitudePct <= maxAmp && drawdownPct >= minDrawdown;
  const isBreakoutWithVolume = box.isBreakoutToday && box.volumeRatio >= minVolRatio;
  const isNearTop = !box.isBreakoutToday && box.distToBreakoutPct <= 3.5;

  return {
    matched: passBox && isBreakoutWithVolume,
    box,
    drawdownPct,
    isNearTop: passBox && isNearTop,
    isBreakoutWithVolume,
  };
}

/** 为指定股票生成标准 AI 横盘箱体标注（含箱体区间 + 突破信号点，规范存储在前复权口径） */
export function buildAiBoxAnnotations(
  stock: StockInfo,
  lookbackDays = 50,
  customRange?: { startDate: string; endDate: string },
): KlineAnnotation[] {
  const now = new Date().toISOString();
  if (customRange) {
    const subBars = stock.bars.filter((b) => b.date >= customRange.startDate && b.date <= customRange.endDate);
    if (subBars.length >= 2) {
      const upper = Number(Math.max(...subBars.map((b) => b.high)).toFixed(2));
      const lower = Number(Math.min(...subBars.map((b) => b.low)).toFixed(2));
      const amp = Number((((upper - lower) / Math.max(0.01, lower)) * 100).toFixed(2));
      return [
        {
          id: `ann-range-${stock.code}-${customRange.startDate}-${customRange.endDate}`,
          stockCode: stock.code,
          kind: 'box',
          label: `框选区间 ${subBars.length}日（振幅 ${amp}%）`,
          startDate: subBars[0].date,
          endDate: subBars[subBars.length - 1].date,
          upperPrice: upper,
          lowerPrice: lower,
          amplitudePct: amp,
          color: '#38bdf8',
          source: 'ai',
          createdAt: now,
        },
      ];
    }
  }

  const box = detectConsolidationBox(stock.bars, lookbackDays);
  if (!box) return [];
  const lastBar = stock.bars[stock.bars.length - 1];
  const anns: KlineAnnotation[] = [
    {
      id: `ann-box-${stock.code}-${box.lookbackDays}`,
      stockCode: stock.code,
      kind: 'box',
      label: `AI 横盘箱体 ${box.lookbackDays}日（振幅 ${box.amplitudePct}%）`,
      startDate: box.startDate,
      endDate: box.endDate,
      upperPrice: box.upperPrice,
      lowerPrice: box.lowerPrice,
      amplitudePct: box.amplitudePct,
      color: '#38bdf8',
      source: 'ai',
      createdAt: now,
    },
  ];
  if (box.isBreakoutToday) {
    anns.push({
      id: `ann-breakout-${stock.code}`,
      stockCode: stock.code,
      kind: 'marker',
      label: `放量突破 (${box.volumeRatio.toFixed(4)}x)`,
      date: lastBar.date,
      price: lastBar.close,
      markerRole: 'breakout',
      color: '#f59e0b',
      source: 'ai',
      createdAt: now,
    });
  }
  return anns;
}

/**
 * 全 A 股白话选股引擎（与回测、模拟盘共用同一过滤与形态/公告口径）
 */
export function runStrategyScreening(strategy: Strategy, stocks: StockInfo[]): {
  hits: ScreenHit[];
  filteredSummary: string;
  missingConsensusNames: string[];
} {
  const { rules } = strategy;
  const hits: ScreenHit[] = [];
  const missingConsensusNames: string[] = [];
  let excludedST = 0;
  let excludedLoss = 0;
  let excludedMissingConsensus = 0;

  for (const stock of stocks) {
    if (rules.excludeST && stock.isST) {
      excludedST += 1;
      continue;
    }
    if (rules.excludeLoss && stock.isLossMaking) {
      excludedLoss += 1;
      continue;
    }
    if (rules.excludeChiNext && stock.board === '创业板') continue;
    if (rules.industries.length > 0 && !rules.industries.includes(stock.industry)) continue;

    const quote = getStockQuote(stock);

    if (strategy.kind === 'box_breakout') {
      if (stock.isSuspendedToday) continue;
      const evalRes = evaluateBoxAtIndex(stock, stock.bars.length - 1, rules);
      if (!evalRes.box) continue;
      const box = evalRes.box;
      const maxAmp = Math.max(2, rules.maxBoxAmplitudePct ?? 15);
      const minDrawdown = Math.max(0, rules.minDrawdownFrom2YHighPct ?? 30);
      const minVolRatio = Math.max(0.5, rules.breakoutVolumeRatio ?? 1.5);

      if (box.amplitudePct <= maxAmp && evalRes.drawdownPct >= minDrawdown) {
        const statusLabel = evalRes.isBreakoutWithVolume
          ? `今日放量突破上沿（量比 ${box.volumeRatio.toFixed(4)}x >= ${minVolRatio}x）`
          : box.isBreakoutToday
            ? `突破上沿但量能不足（量比 ${box.volumeRatio.toFixed(4)}x < ${minVolRatio}x，观察）`
            : box.distToBreakoutPct <= 3
              ? `距上沿仅差 ${box.distToBreakoutPct}%（临近突破）`
              : `箱体窄幅蓄势中（距上沿 ${box.distToBreakoutPct}%）`;

        hits.push({
          stockCode: stock.code,
          stockName: stock.name,
          industry: stock.industry,
          latestPrice: quote.latestPrice,
          changePct: quote.changePct,
          volumeRatio: box.volumeRatio,
          drawdownPct: evalRes.drawdownPct,
          boxUpper: box.upperPrice,
          boxLower: box.lowerPrice,
          boxDays: box.lookbackDays,
          boxAmplitudePct: box.amplitudePct,
          distToBreakoutPct: box.distToBreakoutPct,
          breakoutDate: evalRes.isBreakoutWithVolume ? LATEST_TRADE_DATE : undefined,
          matchReason: `距历史高点回撤 ${evalRes.drawdownPct}% · 近${box.lookbackDays}日振幅 ${box.amplitudePct}% · ${statusLabel}`,
        });
      }
    } else {
      // 年报业绩超预期选股（统一使用 evaluateEarningsFiling）
      const filing = stock.filings.find((f) => f.type === '年报' || f.type === '业绩快报');
      if (!filing) continue;
      const actual = filing.actualProfitGrowth;
      const consensus = filing.consensusProfitGrowth;
      const evalFiling = evaluateEarningsFiling(filing, rules);

      if (!evalFiling.matched) {
        if ((consensus === null || consensus === undefined) && rules.missingConsensusPolicy !== 'use_forecast_or_yoy') {
          excludedMissingConsensus += 1;
          missingConsensusNames.push(stock.name);
        }
        continue;
      }

      const keyPara = filing.paragraphs.find((p) => p.isKeyMetric) ?? filing.paragraphs[0];
      hits.push({
        stockCode: stock.code,
        stockName: stock.name,
        industry: stock.industry,
        latestPrice: quote.latestPrice,
        changePct: quote.changePct,
        volumeRatio: quote.volumeRatio ?? 0,
        drawdownPct: quote.drawdownFrom2YHighPct ?? 0,
        actualGrowth: actual,
        consensusGrowth: consensus,
        surprisePct: evalFiling.surprisePct,
        filingId: filing.id,
        filingQuote: keyPara?.text,
        filingDate: filing.publishDate,
        matchReason: stock.isLimitUpToday
          ? `${evalFiling.reason}（今日一字涨停，买不进已标提示）`
          : evalFiling.reason,
      });
    }
  }

  if (strategy.kind === 'box_breakout') {
    hits.sort((a, b) => (a.distToBreakoutPct ?? 99) - (b.distToBreakoutPct ?? 99));
  } else {
    hits.sort((a, b) => (b.surprisePct ?? -99) - (a.surprisePct ?? -99));
  }

  const parts: string[] = [];
  if (excludedST > 0) parts.push(`已剔除 ST ${excludedST} 只`);
  if (excludedLoss > 0) parts.push(`剔除亏损 ${excludedLoss} 只`);
  if (excludedMissingConsensus > 0) {
    parts.push(`自动过滤无一致预期 ${excludedMissingConsensus} 只（${missingConsensusNames.join('、')}）`);
  }

  return {
    hits,
    filteredSummary: parts.length > 0 ? parts.join(' · ') : '全市场扫描完成',
    missingConsensusNames,
  };
}

export interface HistoricalBacktestData {
  /** 已收盘的市场会话；个股允许缺日。 */
  sessions: readonly string[];
  benchmark: readonly {date:string; close:number}[];
  capturedAt: string;
  traceBox?: (code:string,day:string,levels:ReturnType<typeof dailyLevels>)=>void;
  eligibleOn?: (stock:StockInfo,day:string)=>boolean;
  earningsMatch?: (filing:StockFiling)=>{matched:boolean;reason:string};
}
type HistoricalBacktestOptions = {rangeKey?:BacktestRangeKey;enableFees?:boolean;data?:HistoricalBacktestData;from?:string;through?:string};

/** 获取历史区间起始索引与中文标签 */
function resolveBacktestWindow(rangeKey: BacktestRangeKey,n:number): { startIdx: number; endIdx: number; label: string } {
  const endIdx = n - 1;
  if (rangeKey === '6m') {
    const startIdx = Math.max(55, n - 120);
    return { startIdx, endIdx, label: `近半年（${endIdx - startIdx + 1}个交易日 · 按日盯市）` };
  }
  if (rangeKey === '1y') {
    const startIdx = Math.max(55, n - 240);
    return { startIdx, endIdx, label: `近 1 年（${endIdx - startIdx + 1}个交易日 · 按日盯市）` };
  }
  const startIdx = 55;
  return { startIdx, endIdx, label: `全量历史（${endIdx - startIdx + 1}个交易日 · 按日盯市）` };
}

/**
 * 组合级按日盯市无未来函数轻量回测引擎
 * - 严格按交易日全局推进，遵守初始本金、最大持仓上限、单股仓位、100股一手、T+1、一字涨跌停、停牌顺延、双边费税
 * - 零暗箱参数篡改，完全忠实于白话策略卡片参数
 */
export function runHistoricalBacktest(
  strategy: Strategy,
  stocks: StockInfo[],
  options?: HistoricalBacktestOptions,
): BacktestResult {
  const rangeKey: BacktestRangeKey = options?.rangeKey ?? '1y';
  const enableFees = options?.enableFees ?? true;
  const { rules } = strategy;
  const data=options?.data, sessions=(data?.sessions??TRADING_DATES).filter(d=>!options?.through||d<=options.through);
  if(!sessions.length||sessions.some((d,i)=>i>0&&d<=sessions[i-1]))throw Error('回测交易日必须非空、唯一且升序');
  const window=resolveBacktestWindow(rangeKey,sessions.length);
  const endIdx=window.endIdx;
  const startIdx=options?.from?sessions.findIndex(d=>d>=options.from!):window.startIdx;
  if(startIdx<0||startIdx>endIdx)throw Error('所选区间没有足够的交易日');
  const startDate = sessions[startIdx];
  const endDate = sessions[endIdx];
  const rangeLabel=options?.from?`${startDate} 至 ${endDate}（${endIdx-startIdx+1}个交易日）`:window.label;
  const benchmark=new Map((data?.benchmark??HS300_SERIES).map(b=>[b.date,b.close]));
  if(data&&sessions.slice(startIdx).some(d=>!(Number.isFinite(benchmark.get(d))&&benchmark.get(d)!>0)))throw Error('回测区间缺少基准点位');
  const stockIndex=new Map(stocks.map(stock=>{
    if(stock.bars.some((b,i)=>i>0&&b.date<=stock.bars[i-1].date))throw Error(`${stock.code} 日 K 日期重复或未升序`);
    return [stock.code,new Map(stock.bars.map((bar,i)=>[bar.date,{bar,i}]))];
  }));
  const get=(stock:StockInfo,date:string)=>stockIndex.get(stock.code)?.get(date);
  const tradable=(b:KlineBar|undefined):b is KlineBar=>!!b&&!b.isSuspended&&(!data||b.volume>0&&b.high>b.low);
  const lastMarks=new Map<string,number>();

  const initialCapital = Math.max(10000, rules.initialCapital || 100000);
  const maxPositions = Math.max(1, Math.min(20, Math.round(rules.maxPositions || 5)));
  const posSizePct = Math.max(5, Math.min(100, rules.positionSizePct || 20));
  const stopLossPct = Math.max(1, Math.min(50, rules.stopLossPct || 5));

  interface BtPosition {
    stock: StockInfo;
    buyDayIdx: number;
    buyDate: string;
    buyPrice: number;
    shares: number;
    buyFee: number;
    peakPrice: number;
    stopPrice: number;
    targetHoldDays?: number;
    buyReason: string;
    buySignalDate?: string;
    pendingExit?: { reason:string; date:string };
  }

  let cash = initialCapital;
  const openPositions: BtPosition[] = [];
  const closedTrades: BacktestTrade[] = [];

  // 预索引每个交易日每只股票的公告买入计划（严格公告公开日落在窗口内且次日买）
  const earningsBuyPlan = new Map<number, { stock: StockInfo; reason: string; signalDate:string }[]>();
  const eligibleStocks = stocks.filter((s) => passUniverseFilter(s, rules));
  let priorSignals: {stock:StockInfo; box:BoxDetectionResult; date:string}[]=[];

  if (strategy.kind === 'earnings_surprise') {
    for (const stock of eligibleStocks) {
      for (const filing of stock.filings) {
        const evalRes = data?.earningsMatch?data.earningsMatch(filing):evaluateEarningsFiling(filing, rules);
        if (!evalRes.matched) continue;
        const buyIdx=sessions.findIndex(d=>d>filing.publishDate);
        if (buyIdx < startIdx || buyIdx > endIdx) continue;
        const list = earningsBuyPlan.get(buyIdx) ?? [];
        list.push({
          stock,
          reason: `${filing.period}${filing.type}公告后次日买入（${evalRes.reason}）`,
          signalDate:filing.publishDate,
        });
        earningsBuyPlan.set(buyIdx, list);
      }
    }
  }

  const baseHs300 = benchmark.get(startDate) ?? 1;
  const equityCurve: { date: string; strategyPct: number; hs300Pct: number }[] = [];
  let peakEquity = initialCapital;
  let maxDD = 0;

  for (let dayIdx = startIdx; dayIdx <= endIdx; dayIdx += 1) {
    const currentDate = sessions[dayIdx];
    // Missing observations carry the last known close, never borrow a future bar.
    if(!data)for(const stock of stocks){const b=get(stock,currentDate)?.bar;if(b&&!b.isSuspended)lastMarks.set(stock.code,b.close);}
    const mark=(o:BtPosition)=>lastMarks.get(o.stock.code)??o.buyPrice;

    // 1. 先检查已有持仓是否触发卖出（严格 T+1：当日买入不可当日卖；停牌/一字跌停顺延）
    for (let p = openPositions.length - 1; p >= 0; p -= 1) {
      const pos = openPositions[p];
      if (dayIdx <= pos.buyDayIdx) continue;
      const bar = get(pos.stock,currentDate)?.bar;
      if (!bar || bar.isSuspended || (!data&&bar.isLimitDown)) continue;

      if ((!data || !pos.pendingExit) && bar.close > pos.peakPrice) {
        pos.peakPrice = bar.close;
      }

      const holdingDays = dayIdx - pos.buyDayIdx;
      const drawdownFromPeakPct = ((pos.peakPrice - bar.close) / Math.max(0.01, pos.peakPrice)) * 100;
      const peakGainPct = ((pos.peakPrice - pos.buyPrice) / Math.max(0.01, pos.buyPrice)) * 100;

      let sellReason: string | null = null;
      if (bar.close <= pos.stopPrice) {
        sellReason = `收盘跌破止损线 ¥${pos.stopPrice.toFixed(2)}（-${stopLossPct}% 纪律止损）`;
      } else if (
        rules.takeProfitTriggerPct !== undefined &&
        rules.takeProfitDrawdownPct !== undefined &&
        peakGainPct >= rules.takeProfitTriggerPct &&
        drawdownFromPeakPct >= rules.takeProfitDrawdownPct
      ) {
        sellReason = `最高浮盈 +${peakGainPct.toFixed(1)}% 后回撤 ${drawdownFromPeakPct.toFixed(1)}% 触发移动止盈`;
      } else if (pos.targetHoldDays !== undefined && holdingDays >= pos.targetHoldDays) {
        sellReason = `持有满 ${pos.targetHoldDays} 个交易日按纪律到期卖出`;
      }

      if(data){
        const pending=pos.pendingExit;
        if(!pending){if(sellReason)pos.pendingExit={reason:sellReason,date:currentDate};continue;}
        if(!tradable(bar)||bar.isLimitDown)continue;
        sellReason=pending.reason;
      }
      if (sellReason) {
        const sellPrice = data ? bar.open : bar.close;
        const sellAmount = pos.shares * sellPrice;
        const sellFee = calcSellFee(sellAmount, enableFees);
        cash = Number((cash + sellAmount - sellFee).toFixed(2));
        const netCost = pos.shares * pos.buyPrice + pos.buyFee;
        const netProceeds = sellAmount - sellFee;
        const retPct = Number((((netProceeds - netCost) / Math.max(1, netCost)) * 100).toFixed(2));

        closedTrades.push({
          id: `bt-${strategy.id}-${pos.stock.code}-${pos.buyDate}-${currentDate}`,
          stockCode: pos.stock.code,
          stockName: pos.stock.name,
          buyDate: pos.buyDate,
          buyPrice: pos.buyPrice,
          sellDate: currentDate,
          sellPrice,
          returnPct: retPct,
          holdingDays,
          buyReason: pos.buyReason,
          sellReason,
          ...(data?{buySignalDate:pos.buySignalDate,sellSignalDate:pos.pendingExit!.date}:{}),
        });
        openPositions.splice(p, 1);
      }
    }

    // 2. 扫描当日新买入信号（受 maxPositions 与可用现金约束）
    if (openPositions.length < maxPositions) {
      const heldCodes = new Set(openPositions.map((o) => o.stock.code));

      if (strategy.kind === 'box_breakout') {
        const candidates=data?priorSignals:eligibleStocks.flatMap(stock=>{
          const point=get(stock,currentDate);
          if(!point)return [];
          const res=evaluateBoxAtIndex(stock,point.i,rules);
          return res.matched&&res.box?[{stock,box:res.box,date:currentDate}]:[];
        });
        for (const {stock,box,date:signalDate} of candidates) {
          if (openPositions.length >= maxPositions) break;
          if (heldCodes.has(stock.code)) continue;
          const bar = get(stock,currentDate)?.bar;
          if (!tradable(bar)||data?.eligibleOn&&!data.eligibleOn(stock,currentDate)) continue;
          if (bar.isLimitUp && rules.skipLimitUpBuy !== false) continue;

          const buyPrice = data?bar.open:rules.fillPriceMode === 'trigger' ? box.upperPrice : bar.close;
          const currentEquity=cash+openPositions.reduce((acc,o)=>acc+o.shares*mark(o),0);
          const budget = Math.min(cash, currentEquity * (posSizePct / 100));
          const shares = calcAffordableShares(budget, buyPrice, enableFees);
          if (shares < 100) continue;

          const amount = shares * buyPrice;
          const buyFee = calcBuyFee(amount, enableFees);
          cash = Number((cash - amount - buyFee).toFixed(2));
          const stopPrice = Number(Math.max(box.lowerPrice, buyPrice * (1 - stopLossPct / 100)).toFixed(2));

          openPositions.push({
            stock,
            buyDayIdx: dayIdx,
            buyDate: currentDate,
            buyPrice,
            shares,
            buyFee,
            peakPrice: bar.close,
            stopPrice,
            targetHoldDays: rules.holdingTradingDays,
            buyReason: `近${box.lookbackDays}日振幅 ${box.amplitudePct}%，放量(${box.volumeRatio.toFixed(4)}x)突破上沿 ¥${box.upperPrice}`,
            buySignalDate:signalDate,
          });
          heldCodes.add(stock.code);
        }
      } else {
        const candidates = earningsBuyPlan.get(dayIdx) ?? [];
        for (const cand of candidates) {
          if (openPositions.length >= maxPositions) break;
          if (heldCodes.has(cand.stock.code)) continue;
          const bar = get(cand.stock,currentDate)?.bar;
          if (!tradable(bar)||data?.eligibleOn&&!data.eligibleOn(cand.stock,currentDate)) continue;
          if (bar.isLimitUp && rules.skipLimitUpBuy !== false) continue;

          const buyPrice = data||rules.fillPriceMode!=='close' ? bar.open : bar.close;
          const currentEquity=cash+openPositions.reduce((acc,o)=>acc+o.shares*mark(o),0);
          const budget = Math.min(cash, currentEquity * (posSizePct / 100));
          const shares = calcAffordableShares(budget, buyPrice, enableFees);
          if (shares < 100) continue;

          const amount = shares * buyPrice;
          const buyFee = calcBuyFee(amount, enableFees);
          cash = Number((cash - amount - buyFee).toFixed(2));
          const stopPrice = Number((buyPrice * (1 - stopLossPct / 100)).toFixed(2));

          openPositions.push({
            stock: cand.stock,
            buyDayIdx: dayIdx,
            buyDate: currentDate,
            buyPrice,
            shares,
            buyFee,
            peakPrice: bar.close,
            stopPrice,
            targetHoldDays: rules.holdingTradingDays ?? 20,
            buyReason: cand.reason,
            buySignalDate: cand.signalDate,
          });
          heldCodes.add(cand.stock.code);
        }
      }
    }

    // Today's close is used after the open fills. A missed entry is not silently carried forward.
    if(data){
      for(const stock of stocks){const b=get(stock,currentDate)?.bar;if(b&&!b.isSuspended)lastMarks.set(stock.code,b.close);}
      if(strategy.kind==='box_breakout'){
        priorSignals=eligibleStocks.flatMap(stock=>{
          const point=get(stock,currentDate);
          if(!point||point.bar.isSuspended||point.bar.volume<=0){data.traceBox?.(stock.code,currentDate,null);return [];}
          if(data.eligibleOn&&!data.eligibleOn(stock,currentDate))return [];
          const levels=dailyLevels(stock.bars,point.i,Math.max(5,Math.min(200,Math.round(rules.boxLookbackDays??50))));
          data.traceBox?.(stock.code,currentDate,levels);
          const res=evaluateBoxAtIndex(stock,point.i,rules,levels);
          if((rules.minDrawdownFrom2YHighPct??30)>0&&point.i<500)return [];
          return res.matched&&res.box?[{stock,box:res.box,date:currentDate}]:[];
        });
      }
    }
    const marketValue=openPositions.reduce((acc,pos)=>acc+pos.shares*mark(pos),0);
    const totalEquity = cash + marketValue;
    if (totalEquity > peakEquity) peakEquity = totalEquity;
    const dd = ((peakEquity - totalEquity) / Math.max(1, peakEquity)) * 100;
    if (dd > maxDD) maxDD = dd;

    const hs300Close = benchmark.get(currentDate) ?? baseHs300;
    equityCurve.push({
      date: currentDate,
      strategyPct: Number((((totalEquity - initialCapital) / initialCapital) * 100).toFixed(2)),
      hs300Pct: Number((((hs300Close - baseHs300) / baseHs300) * 100).toFixed(2)),
    });
  }

  // 统计指标（已平仓笔数 + 期末按市价盯市的真实总收益）
  const winTrades = closedTrades.filter((t) => t.returnPct > 0);
  const winRatePct =
    closedTrades.length > 0 ? Number(((winTrades.length / closedTrades.length) * 100).toFixed(1)) : 0;
  const avgReturnPct =
    closedTrades.length > 0
      ? Number((closedTrades.reduce((acc, t) => acc + t.returnPct, 0) / closedTrades.length).toFixed(2))
      : 0;
  const lastCurve = equityCurve[equityCurve.length - 1];
  const cumulativeReturnPct = lastCurve?.strategyPct ?? 0;
  const benchmarkReturnPct = lastCurve?.hs300Pct ?? 0;
  const excessReturnPct = Number((cumulativeReturnPct - benchmarkReturnPct).toFixed(2));

  const sortedDesc = [...closedTrades].sort((a, b) => b.returnPct - a.returnPct);
  const sortedAsc = [...closedTrades].sort((a, b) => a.returnPct - b.returnPct);

  return {
    strategyId: strategy.id,
    strategyVersion: strategy.version,
    rangeKey,
    rangeLabel,
    startDate,
    endDate,
    totalTrades: closedTrades.length,
    openPositionsCount: openPositions.length,
    winRatePct,
    avgReturnPct,
    cumulativeReturnPct,
    benchmarkReturnPct,
    excessReturnPct,
    maxDrawdownPct: Number(maxDD.toFixed(2)),
    equityCurve,
    trades: closedTrades,
    bestTrades: sortedDesc.filter((t) => t.returnPct > 0).slice(0, 3),
    worstTrades: sortedAsc.filter((t) => t.returnPct < 0).slice(0, 3),
    generatedAt: data?.capturedAt??new Date().toLocaleTimeString('zh-CN', { hour12: false }),
  };
}

export function realMarkPrice(code: string, marks?: Record<string, RealQuoteMark | undefined>) {
  const mark = marks?.[code];
  return mark && ['tencent','sina','eastmoney','hithink','parquet'].includes(mark.source) && mark.code === code && Number.isFinite(mark.price) && mark.price > 0
    ? mark.price : undefined;
}

/** 计算模拟盘账本总资产与收益率 */
export function evaluateLedger(ledger: StrategyLedger, liveMarks?: Record<string, RealQuoteMark | undefined>,
  options?: { strictReal?: boolean }) {
  const missing = new Set<string>();
  let pricedMarketValue = 0;
  for (const pos of ledger.positions) {
    let price: number | undefined;
    if (liveMarks || options?.strictReal) {
      price = realMarkPrice(pos.stockCode, liveMarks);
    } else {
      price = STOCK_MAP[pos.stockCode]?.bars.at(-1)?.close ?? pos.buyPrice;
    }
    if (price === undefined) missing.add(pos.stockCode);
    else pricedMarketValue += price * pos.shares;
  }
  // Keep the numeric legacy interface. An incomplete total must never look like a priced portfolio.
  const marketValue = missing.size ? NaN : pricedMarketValue;
  const totalValue = Number((ledger.cash + marketValue).toFixed(2));
  const totalPnl = Number((totalValue - ledger.initialCapital).toFixed(2));
  const returnPct = Number(((totalPnl / Math.max(1, ledger.initialCapital)) * 100).toFixed(2));

  const sellOrders = ledger.orders.filter((o) => o.side === 'sell' && o.status === 'filled');
  const winCount = sellOrders.filter((o) => (o.pnlAmount ?? 0) > 0).length;
  const winRatePct = sellOrders.length > 0 ? Number(((winCount / sellOrders.length) * 100).toFixed(1)) : 0;

  let peak = ledger.initialCapital;
  let maxDd = 0;
  for (const pt of ledger.equityHistory) {
    if (pt.totalValue > peak) peak = pt.totalValue;
    const dd = ((peak - pt.totalValue) / Math.max(1, peak)) * 100;
    if (dd > maxDd) maxDd = dd;
  }

  return {
    missingQuoteCodes: [...missing],
    hasIncompleteQuotes: missing.size > 0,
    pricedMarketValue: Number(pricedMarketValue.toFixed(2)),
    marketValue: Number(marketValue.toFixed(2)),
    totalValue,
    totalPnl,
    returnPct,
    closedTrades: sellOrders.length,
    winRatePct,
    maxDrawdownPct: Number(maxDd.toFixed(2)),
  };
}

/** 为版本历史生成封存旧版模拟盘战绩快照 */
export function createArchivedLedgerSnapshot(ledger: StrategyLedger, marks?: Record<string, RealQuoteMark>): ArchivedLedgerSnapshot {
  const stats = evaluateLedger(ledger, marks);
  return {
    archivedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
    initialCapital: ledger.initialCapital,
    finalValue: stats.totalValue,
    finalReturnPct: stats.returnPct,
    closedWinRatePct: stats.winRatePct,
    closedTrades: stats.closedTrades,
    maxDrawdownPct: stats.maxDrawdownPct,
    cash: ledger.cash,
    positionsCount: ledger.positions.length,
    ordersCount: ledger.orders.length,
    equityHistory: [...ledger.equityHistory],
  };
}

/**
 * 策略扫盘与自动记账引擎
 * - 遵守：A 股 T+1、一字涨停买不进、一字跌停排队待卖、单股仓位、最大持仓上限、预留佣金绝不负现金
 * - 严格幂等：同一交易日同策略同股票同方向不重复刷单/刷信号
 * - 暂停安全：status === 'paused' 时仅停新买入，必须继续守护存量持仓的止损/止盈/到期风控！
 */
export function executeStrategyScan(
  strategy: Strategy,
  ledger: StrategyLedger,
  stocks: StockInfo[],
  enableFees: boolean,
  existingSignals: SignalItem[] = [],
): {
  nextLedger: StrategyLedger;
  newSignals: SignalItem[];
  summary: string;
} {
  if (strategy.status === 'draft' || strategy.status === 'archived') {
    return {
      nextLedger: ledger,
      newSignals: [],
      summary: `${strategy.name} 当前为${strategy.status === 'draft' ? '草稿' : '已归档'}状态，不执行扫盘`,
    };
  }

  const scanDate = LATEST_TRADE_DATE;
  const latestIdx = TRADING_DATES.length - 1;
  const prevTradeDate = TRADING_DATES[Math.max(0, latestIdx - 1)];
  const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });

  // 当日幂等键集合：严格以账本当日已处理订单（含成交、一字涨停跳过、资金不足跳过、跌停排队）为准，
  // 绝不被未落单的初始展示信号误锁死首次模拟建仓！
  const handledKeys = new Set<string>();
  for (const o of ledger.orders) {
    if (o.date === scanDate) {
      handledKeys.add(`${o.side}:${o.stockCode}`);
    }
  }
  // 仅防重复发送相同文案的纯展示信号（已落单或已持仓自然拦截）
  void existingSignals;

  let nextCash = ledger.cash;
  const nextPositions: SimPosition[] = [];
  const nextOrders: SimOrder[] = [...ledger.orders];
  const newSignals: SignalItem[] = [];
  let filledBuys = 0;
  let filledSells = 0;
  let skippedEvents = 0;

  // 1. 存量持仓风控监控（running 与 paused 状态均强制执行，绝不因暂停切断止损保护！）
  for (const rawPos of ledger.positions) {
    const stock = STOCK_MAP[rawPos.stockCode];
    const lastBar = stock?.bars[stock.bars.length - 1];
    if (!stock || !lastBar) {
      nextPositions.push(rawPos);
      continue;
    }

    // 动态根据真实交易日历刷新持有天数倒计时与持仓最高价
    const buyIdx = TRADING_DATES.indexOf(rawPos.buyDate);
    const heldTradingDays = buyIdx >= 0 ? Math.max(0, latestIdx - buyIdx) : 0;
    const dynamicDaysLeft =
      strategy.rules.holdingTradingDays !== undefined
        ? Math.max(0, strategy.rules.holdingTradingDays - heldTradingDays)
        : rawPos.targetSellDaysLeft;
    const nextPeak = Math.max(rawPos.peakPrice || rawPos.buyPrice, lastBar.close);
    const pos: SimPosition = {
      ...rawPos,
      peakPrice: nextPeak,
      targetSellDaysLeft: dynamicDaysLeft,
    };

    // T+1 限制与停牌限制
    if (pos.buyDate === scanDate || lastBar.isSuspended) {
      nextPositions.push(pos);
      continue;
    }

    const peakGainPct = ((pos.peakPrice - pos.buyPrice) / Math.max(0.01, pos.buyPrice)) * 100;
    const ddFromPeakPct = ((pos.peakPrice - lastBar.close) / Math.max(0.01, pos.peakPrice)) * 100;

    let sellKind: SignalItem['kind'] | null = null;
    let sellReason = '';

    if (lastBar.close <= pos.stopLossPrice) {
      sellKind = 'stop_loss';
      sellReason = `收盘价 ¥${lastBar.close.toFixed(2)} 跌破止损位 ¥${pos.stopLossPrice.toFixed(2)}，触发纪律止损`;
    } else if (
      strategy.rules.takeProfitTriggerPct !== undefined &&
      strategy.rules.takeProfitDrawdownPct !== undefined &&
      peakGainPct >= strategy.rules.takeProfitTriggerPct &&
      ddFromPeakPct >= strategy.rules.takeProfitDrawdownPct
    ) {
      sellKind = 'sell';
      sellReason = `最高浮盈 +${peakGainPct.toFixed(1)}% 后回撤 ${ddFromPeakPct.toFixed(1)}%，触发移动止盈`;
    } else if (pos.targetSellDaysLeft !== undefined && pos.targetSellDaysLeft <= 0) {
      sellKind = 'countdown_due';
      sellReason = `持有满 ${strategy.rules.holdingTradingDays ?? 20} 个交易日，按规则到期卖出`;
    }

    if (!sellKind) {
      nextPositions.push(pos);
      continue;
    }

    if (handledKeys.has(`sell:${pos.stockCode}`)) {
      nextPositions.push(pos);
      continue;
    }
    handledKeys.add(`sell:${pos.stockCode}`);

    // A 股一字跌停卖不出 → 标记排队待卖，保留持仓
    if (lastBar.isLimitDown) {
      nextPositions.push(pos);
      nextOrders.unshift({
        id: nextUid(`ord-ld-${pos.stockCode}`),
        strategyId: strategy.id,
        strategyVersion: strategy.version,
        stockCode: pos.stockCode,
        stockName: pos.stockName,
        side: 'sell',
        date: scanDate,
        price: lastBar.close,
        shares: pos.shares,
        amount: 0,
        fee: 0,
        status: 'pending_limit_down',
        reason: `${sellReason}，但今日一字跌停无法成交，已排队顺延至次日`,
        realFollowed: pos.realFollowed,
      });
      newSignals.push({
        id: nextUid(`sig-ld-${pos.stockCode}`),
        strategyId: strategy.id,
        strategyName: strategy.name,
        stockCode: pos.stockCode,
        stockName: pos.stockName,
        kind: sellKind,
        title: `${pos.realFollowed ? '【实盘跟单强提醒】' : ''}${pos.stockName} 触发卖出但一字跌停排队`,
        evidenceText: `${sellReason}；因一字跌停暂未成交，将于次日开盘继续执行。`,
        triggerPrice: lastBar.close,
        triggerDate: scanDate,
        createdAt: nowStr,
        read: false,
        realFollowed: pos.realFollowed,
        isUrgent: true,
      });
      skippedEvents += 1;
      continue;
    }

    const amount = Number((lastBar.close * pos.shares).toFixed(2));
    const sellFee = calcSellFee(amount, enableFees);
    const totalCost = pos.buyPrice * pos.shares + (pos.buyFee ?? 0);
    const pnlAmount = Number((amount - sellFee - totalCost).toFixed(2));
    const pnlPct = Number(((pnlAmount / Math.max(1, totalCost)) * 100).toFixed(2));
    nextCash = Number((nextCash + amount - sellFee).toFixed(2));
    filledSells += 1;

    nextOrders.unshift({
      id: nextUid(`ord-sell-${pos.stockCode}`),
      strategyId: strategy.id,
      strategyVersion: strategy.version,
      stockCode: pos.stockCode,
      stockName: pos.stockName,
      side: 'sell',
      date: scanDate,
      price: lastBar.close,
      shares: pos.shares,
      amount,
      fee: sellFee,
      status: 'filled',
      reason: sellReason,
      pnlAmount,
      pnlPct,
      realFollowed: pos.realFollowed,
    });

    newSignals.push({
      id: nextUid(`sig-sell-${pos.stockCode}`),
      strategyId: strategy.id,
      strategyName: strategy.name,
      stockCode: pos.stockCode,
      stockName: pos.stockName,
      kind: sellKind,
      title: `${pos.realFollowed ? '【实盘跟单强提醒】' : ''}${pos.stockName} 触发卖出`,
      evidenceText: `${sellReason}（扣费净盈亏 ${pnlPct >= 0 ? '+' : ''}${pnlPct}%）`,
      triggerPrice: lastBar.close,
      triggerDate: scanDate,
      createdAt: nowStr,
      read: false,
      realFollowed: pos.realFollowed,
      isUrgent: pos.realFollowed || sellKind === 'stop_loss',
    });
  }

  // 2. 扫描新买入信号（仅 running 状态执行；paused 状态严格跳过新买入！）
  if (strategy.status === 'running') {
    const { hits } = runStrategyScreening(strategy, stocks);
    const heldSet = new Set(nextPositions.map((p) => p.stockCode));
    const minVolRatio = Math.max(0.5, strategy.rules.breakoutVolumeRatio ?? 1.5);

    const buyCandidates = hits.filter((h) => {
      if (heldSet.has(h.stockCode)) return false;
      if (handledKeys.has(`buy:${h.stockCode}`)) return false;
      if (strategy.kind === 'box_breakout') {
        // 严格要求已突破上沿且放量倍数达标
        return Boolean(h.breakoutDate) && h.volumeRatio >= minVolRatio;
      }
      // 年报策略严格与回测同口径：仅对上一交易日披露的公告在次日买入，杜绝当日买或重复买旧公告股
      return h.filingDate === prevTradeDate;
    });

    const evalNow = evaluateLedger({ ...ledger, cash: nextCash, positions: nextPositions });

    for (const hit of buyCandidates) {
      const stock = STOCK_MAP[hit.stockCode];
      const lastBar = stock?.bars[stock.bars.length - 1];
      if (!stock || !lastBar || lastBar.isSuspended) continue;

      handledKeys.add(`buy:${stock.code}`);

      // 一字涨停买不进
      if (lastBar.isLimitUp && strategy.rules.skipLimitUpBuy !== false) {
        skippedEvents += 1;
        nextOrders.unshift({
          id: nextUid(`ord-skip-lu-${stock.code}`),
          strategyId: strategy.id,
          strategyVersion: strategy.version,
          stockCode: stock.code,
          stockName: stock.name,
          side: 'buy',
          date: scanDate,
          price: lastBar.close,
          shares: 0,
          amount: 0,
          fee: 0,
          status: 'skipped_limit_up',
          reason: '开盘一字涨停买不进，按规则放弃本次买入',
        });
        newSignals.push({
          id: nextUid(`sig-lu-${stock.code}`),
          strategyId: strategy.id,
          strategyName: strategy.name,
          stockCode: stock.code,
          stockName: stock.name,
          kind: 'system',
          title: `${stock.name} 命中信号但一字涨停放弃`,
          evidenceText: `${hit.matchReason}；因今日一字涨停无法买入，已自动记录跳过。`,
          triggerPrice: lastBar.close,
          triggerDate: scanDate,
          createdAt: nowStr,
          read: false,
          realFollowed: false,
          isUrgent: false,
          filingId: hit.filingId,
          filingParagraphId: stock.filings[0]?.paragraphs.find((p) => p.isKeyMetric)?.id,
        });
        continue;
      }

      // 持仓数量上限或资金不足校验
      const targetBudget = Math.min(nextCash, evalNow.totalValue * (strategy.rules.positionSizePct / 100));
      const shares = calcAffordableShares(targetBudget, lastBar.close, enableFees);
      if (nextPositions.length >= strategy.rules.maxPositions || shares < 100) {
        skippedEvents += 1;
        nextOrders.unshift({
          id: nextUid(`ord-skip-cash-${stock.code}`),
          strategyId: strategy.id,
          strategyVersion: strategy.version,
          stockCode: stock.code,
          stockName: stock.name,
          side: 'buy',
          date: scanDate,
          price: lastBar.close,
          shares: 0,
          amount: 0,
          fee: 0,
          status: 'skipped_no_cash',
          reason:
            nextPositions.length >= strategy.rules.maxPositions
              ? `已达最大持仓上限（${strategy.rules.maxPositions}只），仅发出信号未自动买入`
              : '模拟盘可用现金不足买满 1 手（含预留佣金），仅发出信号未自动买入',
        });
        newSignals.push({
          id: nextUid(`sig-nocash-${stock.code}`),
          strategyId: strategy.id,
          strategyName: strategy.name,
          stockCode: stock.code,
          stockName: stock.name,
          kind: 'buy',
          title: `${stock.name} 命中买入（资金/仓位达上限）`,
          evidenceText: `${hit.matchReason}；账本现金或持仓只数已达上限，未自动建仓。`,
          triggerPrice: lastBar.close,
          triggerDate: scanDate,
          createdAt: nowStr,
          read: false,
          realFollowed: false,
          isUrgent: false,
          filingId: hit.filingId,
          filingParagraphId: stock.filings[0]?.paragraphs.find((p) => p.isKeyMetric)?.id,
        });
        continue;
      }

      const amount = Number((shares * lastBar.close).toFixed(2));
      const buyFee = calcBuyFee(amount, enableFees);
      nextCash = Number((nextCash - amount - buyFee).toFixed(2));
      filledBuys += 1;

      const stopLossPrice = Number(
        Math.max(hit.boxLower ?? 0, lastBar.close * (1 - strategy.rules.stopLossPct / 100)).toFixed(2),
      );

      nextPositions.push({
        id: nextUid(`pos-${stock.code}`),
        strategyId: strategy.id,
        strategyVersion: strategy.version,
        stockCode: stock.code,
        stockName: stock.name,
        buyDate: scanDate,
        buyPrice: lastBar.close,
        shares,
        buyFee,
        peakPrice: lastBar.close,
        stopLossPrice,
        boxLower: hit.boxLower,
        targetSellDaysLeft: strategy.rules.holdingTradingDays,
        realFollowed: false,
        buyReason: hit.matchReason,
      });

      nextOrders.unshift({
        id: nextUid(`ord-buy-${stock.code}`),
        strategyId: strategy.id,
        strategyVersion: strategy.version,
        stockCode: stock.code,
        stockName: stock.name,
        side: 'buy',
        date: scanDate,
        price: lastBar.close,
        shares,
        amount,
        fee: buyFee,
        status: 'filled',
        reason: hit.matchReason,
      });

      newSignals.push({
        id: nextUid(`sig-buy-${stock.code}`),
        strategyId: strategy.id,
        strategyName: strategy.name,
        stockCode: stock.code,
        stockName: stock.name,
        kind: 'buy',
        title: `${stock.name} 触发买入并已自动模拟记账`,
        evidenceText: `${hit.matchReason}；按收盘价 ¥${lastBar.close.toFixed(2)} 模拟买入 ${shares} 股。`,
        triggerPrice: lastBar.close,
        triggerDate: scanDate,
        createdAt: nowStr,
        read: false,
        realFollowed: false,
        isUrgent: false,
        filingId: hit.filingId,
        filingParagraphId: stock.filings[0]?.paragraphs.find((p) => p.isKeyMetric)?.id,
      });
    }
  }

  // 更新最新净值点，保证账本净值曲线终点与总资产实时一致
  const finalStats = evaluateLedger({ ...ledger, cash: nextCash, positions: nextPositions, orders: nextOrders });
  const nextEquityHistory = [...ledger.equityHistory];
  if (nextEquityHistory.length > 0) {
    const lastIdx = nextEquityHistory.length - 1;
    const prevPt = nextEquityHistory[lastIdx];
    if (prevPt.date === scanDate) {
      nextEquityHistory[lastIdx] = {
        ...prevPt,
        totalValue: finalStats.totalValue,
        returnPct: finalStats.returnPct,
      };
    } else {
      nextEquityHistory.push({
        date: scanDate,
        totalValue: finalStats.totalValue,
        returnPct: finalStats.returnPct,
        hs300Pct: prevPt.hs300Pct,
      });
    }
  }

  const nextLedger: StrategyLedger = {
    ...ledger,
    cash: nextCash,
    positions: nextPositions,
    orders: nextOrders,
    equityHistory: nextEquityHistory,
  };

  const pauseHint = strategy.status === 'paused' ? '（暂停态仅守护存量持仓风控，不扫新买）' : '';
  const summary =
    filledBuys + filledSells + skippedEvents === 0
      ? `${strategy.name} 扫盘完成${pauseHint}：当日无新增未处理信号`
      : `${strategy.name} 扫盘完成${pauseHint}：自动买入 ${filledBuys} 笔、卖出 ${filledSells} 笔、规则跳过/排队 ${skippedEvents} 笔`;

  return { nextLedger, newSignals, summary };
}
