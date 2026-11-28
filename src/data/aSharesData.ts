import type { IntradayPoint, KlineBar, StockFiling, StockInfo, UpcomingFilingEvent } from '../types';

/**
 * 确定性伪随机数生成器（LCG），保证所有内置 A 股行情与回测结果可复现
 */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/**
 * 生成截至 2026-11-20 的 N 个 A 股交易日（自动跳过周末与主要法定长假）
 */
export function generateTradingDates(count = 280): string[] {
  const holidays = new Set([
    '2025-10-01',
    '2025-10-02',
    '2025-10-03',
    '2025-10-06',
    '2025-10-07',
    '2026-01-01',
    '2026-01-02',
    '2026-02-16',
    '2026-02-17',
    '2026-02-18',
    '2026-02-19',
    '2026-02-20',
    '2026-04-06',
    '2026-05-01',
    '2026-05-04',
    '2026-05-05',
    '2026-06-19',
    '2026-09-25',
    '2026-10-01',
    '2026-10-02',
    '2026-10-05',
    '2026-10-06',
    '2026-10-07',
  ]);
  const dates: string[] = [];
  const cursor = new Date('2026-11-20T00:00:00+08:00');
  while (dates.length < count) {
    const day = cursor.getDay();
    const yyyy = cursor.getFullYear();
    const mm = String(cursor.getMonth() + 1).padStart(2, '0');
    const dd = String(cursor.getDate()).padStart(2, '0');
    const ds = `${yyyy}-${mm}-${dd}`;
    if (day !== 0 && day !== 6 && !holidays.has(ds)) {
      dates.push(ds);
    }
    cursor.setDate(cursor.getDate() - 1);
  }
  return dates.reverse();
}

export const TRADING_DATES: string[] = generateTradingDates(280);
export const LATEST_TRADE_DATE: string = TRADING_DATES[TRADING_DATES.length - 1];

/** 沪深 300 同期基准曲线（用于回测和模拟盘对比） */
export const HS300_SERIES: { date: string; close: number }[] = (() => {
  const rng = createRng(300300);
  let val = 3580;
  return TRADING_DATES.map((date, idx) => {
    const drift = idx > 210 ? 0.0008 : idx > 120 ? -0.0003 : 0.0004;
    const shock = (rng() - 0.49) * 0.013;
    val = Number((val * (1 + drift + shock)).toFixed(2));
    return { date, close: val };
  });
})();

export interface MarketIndexSnapshot {
  source: 'tencent' | 'unavailable';
  name: string;
  code: string;
  price: number | null;
  changePct: number | null;
  amountBillion: number | null;
  trend?: number[];
}

export const MARKET_INDICES: MarketIndexSnapshot[] = [
  ['上证指数', '000001'], ['深证成指', '399001'], ['创业板指', '399006'], ['科创50', '000688'], ['沪深300', '000300'],
].map(([name, code]) => ({ name, code, source: 'unavailable', price: null, changePct: null, amountBillion: null }));

/** 构造日内分时数据（09:30 - 11:30, 13:00 - 15:00） */
function buildIntraday(prevClose: number, lastClose: number, baseVol: number, seed: number, isLimitUp?: boolean): IntradayPoint[] {
  const rng = createRng(seed + 777);
  const times: string[] = [];
  for (let m = 0; m <= 120; m += 5) {
    const total = 9 * 60 + 30 + m;
    times.push(`${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`);
  }
  for (let m = 5; m <= 120; m += 5) {
    const total = 13 * 60 + m;
    times.push(`${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`);
  }

  let price = isLimitUp ? lastClose : prevClose * (1 + (rng() - 0.5) * 0.006);
  let cumVal = 0;
  let cumVol = 0;
  return times.map((time, idx) => {
    const progress = idx / (times.length - 1);
    if (isLimitUp) {
      price = lastClose;
    } else {
      const target = prevClose + (lastClose - prevClose) * progress;
      const noise = (rng() - 0.5) * prevClose * 0.008;
      price = idx === times.length - 1 ? lastClose : Number((target * 0.72 + price * 0.28 + noise).toFixed(2));
    }
    const vol = Math.round((baseVol / times.length) * (0.65 + rng() * 0.9) * (idx < 4 || idx > times.length - 5 ? 1.5 : 1));
    cumVal += price * vol;
    cumVol += vol;
    return {
      time,
      price,
      avgPrice: Number((cumVal / Math.max(1, cumVol)).toFixed(2)),
      volume: vol,
    };
  });
}

type PatternArchetype =
  | 'box_breakout_now' // 前期筑底+中间假突破反例+近55日窄箱体+近1日放量突破
  | 'box_near_top' // 近55日窄箱体+目前贴近箱体上沿等待突破
  | 'box_mid_flat' // 近60日窄箱体中枢运行
  | 'earnings_rally' // 年报超预期后主升行情
  | 'earnings_pullback' // 年报超预期但短期回撤（反例）
  | 'limit_up_today' // 当日一字涨停买不进
  | 'downtrend_st' // 下跌亏损 ST 股
  | 'suspended_today'; // 当日停牌

interface StockBlueprint {
  code: string;
  name: string;
  pinyin: string;
  exchange: 'SH' | 'SZ';
  board: '主板' | '创业板' | '科创板';
  industry: string;
  concepts: string[];
  basePrice: number;
  twoYearHigh: number;
  baseVol: number; // 日均成交量（股）
  seed: number;
  archetype: PatternArchetype;
  isST?: boolean;
  isLossMaking?: boolean;
  peTtm: number | null;
  pb: number | null;
  dividendYield: number | null;
  revenueGrowth: number | null;
  profitGrowth: number | null;
  consensusProfitGrowth: number | null;
  marketCapBillion: number;
  turnoverRate: number | null;
  filingSpec?: {
    title: string;
    type: StockFiling['type'];
    publishDayOffsetFromEnd: number; // 距离最新交易日往前多少个交易日发布
    period: string;
    actualProfitGrowth: number;
    consensusProfitGrowth: number | null;
    forecastUpperGrowth?: number;
    paragraphs: { section: string; text: string; isKeyMetric?: boolean }[];
  };
}

/**
 * 依据真实金融形态模板生成 280 日 K 线序列（约 14 个月，满足 50~90 日长周期箱体与近 1 年回测）
 */
function buildBars(bp: StockBlueprint): KlineBar[] {
  const rng = createRng(bp.seed);
  const bars: KlineBar[] = [];
  const n = TRADING_DATES.length;
  let price = bp.basePrice;

  // 预设箱体中心，确保老登股满足近 50~65 日窄幅横盘（核心振幅约 9%–13%）
  const boxCenter = bp.basePrice;
  const boxHalfBand = boxCenter * 0.048;

  // 关键历史节点索引（基于 280 日，保证前 55 日高位回落后有足够横盘天数供严格 50 日回测验证）
  const divDayIdx = n - 110; // 分红除权日
  const recentBoxStart = n - 68; // 当前 68 日低位横盘箱体起点
  const histBreakoutIdxA = n - 116; // 历史第 1 次突破日（此前至少连续 65 日窄幅横盘，满足 50/60 日无截断检验）
  const histBreakoutIdxB = n - 112; // box_near_top 历史成功突破日

  for (let i = 0; i < n; i++) {
    const date = TRADING_DATES[i];
    const adjFactor = i < divDayIdx ? 0.96 : 1.0;

    let open = price;
    let close = price;
    let high = price;
    let low = price;
    let volMult = 0.75 + rng() * 0.55;
    let isLimitUp = false;
    let isLimitDown = false;
    const isSuspended = bp.archetype === 'suspended_today' && i === n - 1;

    if (isSuspended) {
      // 停牌当日：开高低收全等于昨收，成交量/额严格为 0
      open = price;
      close = price;
      high = price;
      low = price;
      volMult = 0;
    } else if (bp.archetype === 'box_breakout_now' || bp.archetype === 'box_near_top' || bp.archetype === 'box_mid_flat') {
      if (i < 42) {
        // 第 0–41 天：从近两年高点区间逐步回落至低位（确保历史时点回撤 >= 35% 无未来函数！）
        const peakMult = Math.max(1.58, bp.twoYearHigh / Math.max(1, boxCenter));
        const t = i / 41;
        const target = boxCenter * (peakMult - (peakMult - 1.0) * Math.pow(t, 0.75));
        close = target * (0.988 + rng() * 0.024);
        open = i === 0 ? target * 1.01 : price;
      } else if (i >= 42 && i < recentBoxStart) {
        // 中期长箱体（连续 ~110 日低位窄幅横盘）+ 历史突破样本（区分盈利和假突破止损反例）
        if (i === histBreakoutIdxA && bp.archetype === 'box_breakout_now') {
          open = boxCenter + boxHalfBand * 0.5;
          close = boxCenter + boxHalfBand * 1.42;
          volMult = 1.98;
        } else if (i > histBreakoutIdxA && i < histBreakoutIdxA + 18 && bp.archetype === 'box_breakout_now') {
          const step = i - histBreakoutIdxA;
          const mult = step < 3 ? 1.068 + step * 0.008 : 1.08 - (step - 2) * 0.018;
          close = boxCenter * Math.max(0.885, mult) * (0.992 + rng() * 0.014);
          open = price;
        } else if (i === histBreakoutIdxB && bp.archetype === 'box_near_top') {
          open = boxCenter + boxHalfBand * 0.52;
          close = boxCenter + boxHalfBand * 1.45;
          volMult = 2.02;
        } else if (i > histBreakoutIdxB && i < histBreakoutIdxB + 22 && bp.archetype === 'box_near_top') {
          const step = i - histBreakoutIdxB;
          const mult = step <= 11 ? 1.07 + step * 0.023 : 1.32 - (step - 11) * 0.026;
          close = boxCenter * Math.max(0.99, mult) * (0.994 + rng() * 0.012);
          open = price;
        } else {
          // 严格收束在窄幅箱体内运行，保证 50~65 日严格振幅 <= 14%
          const wave = Math.sin((i - 42) * 0.24 + bp.seed) * boxHalfBand * 0.65;
          close = boxCenter + wave + (rng() - 0.5) * boxHalfBand * 0.24;
          close = Math.min(boxCenter + boxHalfBand * 0.8, Math.max(boxCenter - boxHalfBand * 0.8, close));
          open = price * 0.3 + close * 0.7 + (rng() - 0.5) * boxHalfBand * 0.14;
          open = Math.min(boxCenter + boxHalfBand * 0.84, Math.max(boxCenter - boxHalfBand * 0.84, open));
        }
      } else {
        // 最近 68 天标准低位横盘箱体！
        const tailIdx = n - 1 - i; // 0 是今天
        if (bp.archetype === 'box_breakout_now' && tailIdx === 0) {
          open = boxCenter + boxHalfBand * 0.55;
          close = boxCenter + boxHalfBand * 1.38;
          volMult = 2.05;
        } else if (bp.archetype === 'box_breakout_now' && tailIdx === 1) {
          open = boxCenter + boxHalfBand * 0.15;
          close = boxCenter + boxHalfBand * 0.62;
          volMult = 1.35;
        } else if (bp.archetype === 'box_near_top' && tailIdx === 0) {
          open = boxCenter + boxHalfBand * 0.55;
          close = boxCenter + boxHalfBand * 0.86;
          volMult = 1.62;
        } else {
          const wave = Math.sin((i - recentBoxStart) * 0.28 + bp.seed) * boxHalfBand * 0.68;
          close = boxCenter + wave + (rng() - 0.5) * boxHalfBand * 0.25;
          close = Math.min(boxCenter + boxHalfBand * 0.82, Math.max(boxCenter - boxHalfBand * 0.82, close));
          open = price * 0.3 + close * 0.7 + (rng() - 0.5) * boxHalfBand * 0.15;
          open = Math.min(boxCenter + boxHalfBand * 0.85, Math.max(boxCenter - boxHalfBand * 0.85, open));
        }
      }

      const bodyHigh = Math.max(open, close);
      const bodyLow = Math.min(open, close);
      const isTightZone =
        (i >= 42 && i < histBreakoutIdxA && bp.archetype === 'box_breakout_now') ||
        (i >= 42 && i < histBreakoutIdxB && bp.archetype === 'box_near_top') ||
        (i >= 42 && i < recentBoxStart && bp.archetype === 'box_mid_flat') ||
        (i >= recentBoxStart && n - 1 - i > 0);
      const wickScale = isTightZone ? 0.005 : 0.012;
      high = bodyHigh * (1 + rng() * wickScale);
      low = bodyLow * (1 - rng() * wickScale);
      if (isTightZone) {
        high = Math.min(boxCenter + boxHalfBand * 0.94, high);
        low = Math.max(boxCenter - boxHalfBand * 0.94, low);
      }
    } else if (bp.archetype === 'earnings_rally' || bp.archetype === 'earnings_pullback') {
      const pubIdx = bp.filingSpec ? n - 1 - bp.filingSpec.publishDayOffsetFromEnd : n - 16;
      if (i < pubIdx) {
        const drift = (rng() - 0.48) * 0.02;
        close = price * (1 + drift);
        open = price * (1 + (rng() - 0.5) * 0.008);
      } else if (i === pubIdx + 1) {
        open = price * (bp.archetype === 'earnings_rally' ? 1.032 : 1.045);
        close = open * (bp.archetype === 'earnings_rally' ? 1.028 : 0.992);
        volMult = 2.2;
      } else if (i > pubIdx + 1 && i <= pubIdx + 22) {
        const stepDrift = bp.archetype === 'earnings_rally' ? 0.0075 : -0.0055;
        open = price * (1 + (rng() - 0.5) * 0.008);
        close = open * (1 + stepDrift + (rng() - 0.5) * 0.018);
        volMult = 1.25 + rng() * 0.5;
      } else {
        open = price * (1 + (rng() - 0.5) * 0.008);
        close = open * (1 + (rng() - 0.49) * 0.02);
      }
      high = Math.max(open, close) * (1 + rng() * 0.015);
      low = Math.min(open, close) * (1 - rng() * 0.015);
    } else if (bp.archetype === 'limit_up_today') {
      if (i === n - 1) {
        // 按 A 股真实板块涨跌幅计算一字涨停价（创业板/科创板 20%，ST 5%，主板 10%）
        const limitMult = bp.isST ? 1.05 : bp.board === '创业板' || bp.board === '科创板' ? 1.2 : 1.1;
        const limitPrice = Number((price * limitMult).toFixed(2));
        open = limitPrice;
        high = limitPrice;
        low = limitPrice;
        close = limitPrice;
        isLimitUp = true;
        volMult = 0.25;
      } else {
        open = price * (1 + (rng() - 0.5) * 0.01);
        close = open * (1 + 0.001 + (rng() - 0.48) * 0.024);
        high = Math.max(open, close) * (1 + rng() * 0.016);
        low = Math.min(open, close) * (1 - rng() * 0.016);
      }
    } else if (bp.archetype === 'downtrend_st') {
      open = price * (1 + (rng() - 0.52) * 0.01);
      close = open * (1 - 0.0018 + (rng() - 0.52) * 0.024);
      high = Math.max(open, close) * (1 + rng() * 0.012);
      low = Math.min(open, close) * (1 - rng() * 0.014);
    } else {
      // suspended_today：前 n-1 天正常波动，最后一天已由 isSuspended 置平且量额为 0
      open = price * (1 + (rng() - 0.5) * 0.008);
      close = open * (1 + (rng() - 0.49) * 0.018);
      high = Math.max(open, close) * (1 + rng() * 0.012);
      low = Math.min(open, close) * (1 - rng() * 0.012);
    }

    open = Number(Math.max(1.2, open).toFixed(2));
    close = Number(Math.max(1.2, close).toFixed(2));
    high = Number(Math.max(open, close, high).toFixed(2));
    low = Number(Math.min(open, close, low).toFixed(2));
    const volume = isSuspended ? 0 : Math.round(bp.baseVol * volMult);
    const amount = isSuspended ? 0 : Math.round(volume * ((open + close) / 2));

    bars.push({
      date,
      open,
      high,
      low,
      close,
      volume,
      amount,
      adjFactor,
      isLimitUp,
      isLimitDown,
      isSuspended,
    });
    price = close;
  }

  return bars;
}

const BLUEPRINTS: StockBlueprint[] = [
  // ========= 一、老登低位横盘典型组 =========
  {
    code: '600011',
    name: '华能国际',
    pinyin: 'HNGJ',
    exchange: 'SH',
    board: '主板',
    industry: '电力',
    concepts: ['火电龙头', '高股息', '绿电转型', '央企改革'],
    basePrice: 7.85,
    twoYearHigh: 12.6,
    baseVol: 62_400_000,
    seed: 600011,
    archetype: 'box_breakout_now',
    peTtm: 11.4,
    pb: 1.48,
    dividendYield: 4.35,
    revenueGrowth: 3.8,
    profitGrowth: 21.4,
    consensusProfitGrowth: 14.5,
    marketCapBillion: 1310,
    turnoverRate: 1.62,
    filingSpec: {
      title: '2026年三季度业绩及煤电度电盈利说明公告',
      type: '业绩快报',
      publishDayOffsetFromEnd: 18,
      period: '2026Q3',
      actualProfitGrowth: 21.4,
      consensusProfitGrowth: 14.5,
      paragraphs: [
        {
          section: '一、核心经营概况',
          text: '报告期内，受益于长协动力煤履约率保持高位及现货煤价同比回落，公司煤电板块度电燃料成本同比下降 6.8%，整体盈利能力显著修复。',
        },
        {
          section: '二、归母净利润与新能源装机',
          text: '2026 年前三季度公司实现归母净利润 112.6 亿元，同比增长 21.4%（高于披露前机构一致预期 14.5%）；同期新增风电、光伏并网容量 5.4GW，绿电利润贡献占比提升至 38.2%。',
          isKeyMetric: true,
        },
        {
          section: '三、分红与现金流',
          text: '经营活动产生的现金流量净额同比增长 18.6%，公司计划维持稳定现金分红政策，重视长期股东回报。',
        },
      ],
    },
  },
  {
    code: '600886',
    name: '国投电力',
    pinyin: 'GTDL',
    exchange: 'SH',
    board: '主板',
    industry: '电力',
    concepts: ['雅砻江水电', '高股息', '央企蓝筹'],
    basePrice: 13.4,
    twoYearHigh: 20.1,
    baseVol: 34_800_000,
    seed: 600886,
    archetype: 'box_breakout_now',
    peTtm: 13.8,
    pb: 1.72,
    dividendYield: 4.12,
    revenueGrowth: 6.2,
    profitGrowth: 12.8,
    consensusProfitGrowth: 10.2,
    marketCapBillion: 1086,
    turnoverRate: 0.94,
  },
  {
    code: '600900',
    name: '长江电力',
    pinyin: 'CJDL',
    exchange: 'SH',
    board: '主板',
    industry: '电力',
    concepts: ['水电龙头', '核心高股息', '红利低波'],
    basePrice: 27.6,
    twoYearHigh: 41.2,
    baseVol: 48_500_000,
    seed: 600900,
    archetype: 'box_near_top',
    peTtm: 19.6,
    pb: 3.12,
    dividendYield: 3.88,
    revenueGrowth: 5.4,
    profitGrowth: 9.6,
    consensusProfitGrowth: 8.8,
    marketCapBillion: 6980,
    turnoverRate: 0.42,
  },
  {
    code: '601398',
    name: '工商银行',
    pinyin: 'GSYH',
    exchange: 'SH',
    board: '主板',
    industry: '银行',
    concepts: ['国有大行', '红利央企', '高股息'],
    basePrice: 5.62,
    twoYearHigh: 8.35,
    baseVol: 215_000_000,
    seed: 601398,
    archetype: 'box_near_top',
    peTtm: 5.4,
    pb: 0.56,
    dividendYield: 5.42,
    revenueGrowth: 1.2,
    profitGrowth: 2.6,
    consensusProfitGrowth: 2.1,
    marketCapBillion: 20450,
    turnoverRate: 0.19,
  },
  {
    code: '601088',
    name: '中国神华',
    pinyin: 'ZGSH',
    exchange: 'SH',
    board: '主板',
    industry: '煤炭',
    concepts: ['煤电一体化', '高股息标杆', '红利低波'],
    basePrice: 36.2,
    twoYearHigh: 53.8,
    baseVol: 19_200_000,
    seed: 601088,
    archetype: 'box_near_top',
    peTtm: 12.1,
    pb: 1.75,
    dividendYield: 5.86,
    revenueGrowth: -1.4,
    profitGrowth: 3.2,
    consensusProfitGrowth: 1.5,
    marketCapBillion: 7420,
    turnoverRate: 0.31,
  },
  {
    code: '600887',
    name: '伊利股份',
    pinyin: 'YLGF',
    exchange: 'SH',
    board: '主板',
    industry: '食品饮料',
    concepts: ['乳业白马', '高股息消费', '内需复苏'],
    basePrice: 26.4,
    twoYearHigh: 40.6,
    baseVol: 39_600_000,
    seed: 600887,
    archetype: 'box_mid_flat',
    peTtm: 15.2,
    pb: 3.05,
    dividendYield: 4.55,
    revenueGrowth: 2.4,
    profitGrowth: 7.8,
    consensusProfitGrowth: 6.0,
    marketCapBillion: 1715,
    turnoverRate: 0.78,
  },
  {
    code: '600585',
    name: '海螺水泥',
    pinyin: 'HLSN',
    exchange: 'SH',
    board: '主板',
    industry: '建材',
    concepts: ['水泥龙头', '低估值周期', '高股息'],
    basePrice: 23.1,
    twoYearHigh: 36.8,
    baseVol: 24_500_000,
    seed: 600585,
    archetype: 'box_mid_flat',
    peTtm: 13.4,
    pb: 0.68,
    dividendYield: 4.18,
    revenueGrowth: -3.2,
    profitGrowth: 4.1,
    consensusProfitGrowth: 2.5,
    marketCapBillion: 1240,
    turnoverRate: 0.64,
  },
  {
    code: '600023',
    name: '浙能电力',
    pinyin: 'ZNDL',
    exchange: 'SH',
    board: '主板',
    industry: '公用事业',
    concepts: ['区域电力', '核电参股', '高股息'],
    basePrice: 5.45,
    twoYearHigh: 8.12,
    baseVol: 52_000_000,
    seed: 600023,
    archetype: 'box_mid_flat',
    peTtm: 10.6,
    pb: 1.08,
    dividendYield: 4.72,
    revenueGrowth: 4.5,
    profitGrowth: 15.1,
    consensusProfitGrowth: 11.0,
    marketCapBillion: 752,
    turnoverRate: 0.88,
  },

  // ========= 二、年报业绩超预期典型组 =========
  {
    code: '600660',
    name: '福耀玻璃',
    pinyin: 'FYBL',
    exchange: 'SH',
    board: '主板',
    industry: '汽车零部件',
    concepts: ['汽车玻璃全球龙头', '智能天幕', '出海白马'],
    basePrice: 48.2,
    twoYearHigh: 63.5,
    baseVol: 18_400_000,
    seed: 600660,
    archetype: 'earnings_rally',
    peTtm: 18.4,
    pb: 3.92,
    dividendYield: 2.95,
    revenueGrowth: 24.6,
    profitGrowth: 38.2,
    consensusProfitGrowth: 18.0,
    marketCapBillion: 1460,
    turnoverRate: 1.15,
    filingSpec: {
      title: '2025年年度报告（及2026年经营展望摘要）',
      type: '年报',
      publishDayOffsetFromEnd: 11,
      period: '2025年报',
      actualProfitGrowth: 38.2,
      consensusProfitGrowth: 18.0,
      forecastUpperGrowth: 32.0,
      paragraphs: [
        {
          section: '第三节 管理层讨论与分析',
          text: '报告期内，全球汽车智能化与全景天幕渗透率加速提升，高附加值产品（HUD抬头显示玻璃、调光天幕、双层隔音玻璃）占汽车玻璃营收比例同比提高 7.4 个百分点至 58.6%。',
        },
        {
          section: '核心财务指标说明',
          text: '全年实现营业收入 418.4 亿元，同比增长 24.6%；归属于上市公司股东的净利润 78.9 亿元，同比增长 38.2%，较披露前市场一致预期（+18.0%）高出 20.2 个百分点，新签海外车企定点订单同比大幅增加。',
          isKeyMetric: true,
        },
        {
          section: '利润分配预案',
          text: '拟向全体股东每 10 股派发现金红利 15.5 元（含税），现金分红率维持在 60% 以上。',
        },
      ],
    },
  },
  {
    code: '300760',
    name: '迈瑞医疗',
    pinyin: 'MRYL',
    exchange: 'SZ',
    board: '创业板',
    industry: '医药生物',
    concepts: ['医疗器械龙头', '海外高端突破', 'AI医疗'],
    basePrice: 268.0,
    twoYearHigh: 356.0,
    baseVol: 6_200_000,
    seed: 300760,
    archetype: 'earnings_rally',
    peTtm: 24.1,
    pb: 8.6,
    dividendYield: 2.45,
    revenueGrowth: 19.5,
    profitGrowth: 29.4,
    consensusProfitGrowth: 12.0,
    marketCapBillion: 3480,
    turnoverRate: 0.72,
    filingSpec: {
      title: '2025年年度报告全文摘要',
      type: '年报',
      publishDayOffsetFromEnd: 16,
      period: '2025年报',
      actualProfitGrowth: 29.4,
      consensusProfitGrowth: 12.0,
      forecastUpperGrowth: 24.0,
      paragraphs: [
        {
          section: '一、国际市场突破进展',
          text: '公司高端监护仪、超声与体外诊断流水线在欧洲及拉美顶级医院持续突破，国际业务收入占比首次超过 48%，毛利率稳步上行。',
        },
        {
          section: '二、年度业绩超预期亮点',
          text: '全年实现归母净利润 149.2 亿元，同比增长 29.4%，显著超出披露前机构一致预期（+12.0%）17.4 个百分点；其中海外 IVD 化学发光装机量创历史新高。',
          isKeyMetric: true,
        },
      ],
    },
  },
  {
    code: '600690',
    name: '海尔智家',
    pinyin: 'HEZJ',
    exchange: 'SH',
    board: '主板',
    industry: '家用电器',
    concepts: ['白电龙头', '海外创牌', '高股息消费'],
    basePrice: 27.2,
    twoYearHigh: 38.5,
    baseVol: 32_100_000,
    seed: 600690,
    archetype: 'earnings_rally',
    peTtm: 13.6,
    pb: 2.42,
    dividendYield: 3.65,
    revenueGrowth: 11.8,
    profitGrowth: 27.6,
    consensusProfitGrowth: 11.5,
    marketCapBillion: 2780,
    turnoverRate: 0.85,
    filingSpec: {
      title: '2025年年度报告及数字化降本增效进展',
      type: '年报',
      publishDayOffsetFromEnd: 19,
      period: '2025年报',
      actualProfitGrowth: 27.6,
      consensusProfitGrowth: 11.5,
      paragraphs: [
        {
          section: '经营亮点摘要',
          text: '卡萨帝高端品牌零售额同比增长 22%，同时全球供应链数字化改造推动销售及管理费用率同比优化 1.4 个百分点。',
        },
        {
          section: '盈利超预期说明',
          text: '归属于母公司股东净利润同比增长 27.6%，较机构一致预期（+11.5%）超预期 16.1 个百分点，现金流质量保持行业领先。',
          isKeyMetric: true,
        },
      ],
    },
  },
  {
    code: '600309',
    name: '万华化学',
    pinyin: 'WHHX',
    exchange: 'SH',
    board: '主板',
    industry: '化工',
    concepts: ['聚氨酯龙头', '新材料', '周期成长'],
    basePrice: 78.4,
    twoYearHigh: 109.2,
    baseVol: 21_000_000,
    seed: 600309,
    archetype: 'earnings_pullback',
    peTtm: 14.5,
    pb: 2.55,
    dividendYield: 2.68,
    revenueGrowth: 16.4,
    profitGrowth: 26.8,
    consensusProfitGrowth: 10.5,
    marketCapBillion: 2420,
    turnoverRate: 0.91,
    filingSpec: {
      title: '2025年年度报告（精细化工与新材料放量）',
      type: '年报',
      publishDayOffsetFromEnd: 32,
      period: '2025年报',
      actualProfitGrowth: 26.8,
      consensusProfitGrowth: 10.5,
      paragraphs: [
        {
          section: '主营业务回顾',
          text: '聚氨酯系列销量稳步增长，POE、柠檬醛等精细化学品及新材料项目集中投产贡献增量利润。',
        },
        {
          section: '利润表现与行业风险提示',
          text: '报告期归母净利润同比增长 26.8%（超出市场一致预期 +10.5% 达 16.3 个百分点）；但需关注国际原油价格短期剧烈波动对石化板块价差的阶段性压制。',
          isKeyMetric: true,
        },
      ],
    },
  },

  // ========= 三、缺少一致预期覆盖（用于演示兜底口径） =========
  {
    code: '603195',
    name: '公牛集团',
    pinyin: 'GNJT',
    exchange: 'SH',
    board: '主板',
    industry: '家用电器',
    concepts: ['民用电工龙头', '新能源充电枪', '高分红'],
    basePrice: 72.5,
    twoYearHigh: 108.0,
    baseVol: 4_800_000,
    seed: 603195,
    archetype: 'earnings_rally',
    peTtm: 20.1,
    pb: 5.9,
    dividendYield: 3.9,
    revenueGrowth: 18.2,
    profitGrowth: 33.5,
    consensusProfitGrowth: null, // 故意缺券商一致预期
    marketCapBillion: 960,
    turnoverRate: 0.41,
    filingSpec: {
      title: '2025年年度报告（电连接与智能无主灯双轮驱动）',
      type: '年报',
      publishDayOffsetFromEnd: 14,
      period: '2025年报',
      actualProfitGrowth: 33.5,
      consensusProfitGrowth: null,
      forecastUpperGrowth: 28.0,
      paragraphs: [
        {
          section: '主要财务数据',
          text: '2025 年度归母净利润同比增长 33.5%，高于此前业绩预告上限（+28.0%）；本标的披露前暂无公开券商一致预期覆盖。',
          isKeyMetric: true,
        },
      ],
    },
  },

  // ========= 四、边界测试标的（一字涨停 / 停牌 / ST亏损） =========
  {
    code: '300308',
    name: '中际旭创',
    pinyin: 'ZJXC',
    exchange: 'SZ',
    board: '创业板',
    industry: '通信',
    concepts: ['光模块龙头', 'AI算力', '800G/1.6T'],
    basePrice: 142.0,
    twoYearHigh: 178.0,
    baseVol: 28_000_000,
    seed: 300308,
    archetype: 'limit_up_today',
    peTtm: 31.2,
    pb: 9.4,
    dividendYield: 0.65,
    revenueGrowth: 82.4,
    profitGrowth: 96.5,
    consensusProfitGrowth: 68.0,
    marketCapBillion: 1760,
    turnoverRate: 0.48,
    filingSpec: {
      title: '2025年年度报告及1.6T高速光模块出货进展',
      type: '年报',
      publishDayOffsetFromEnd: 1,
      period: '2025年报',
      actualProfitGrowth: 96.5,
      consensusProfitGrowth: 68.0,
      paragraphs: [
        {
          section: '高速光模块订单爆发',
          text: '受益于北美及国内算力集群建设提速，报告期归母净利润同比大增 96.5%，大幅超出机构一致预期（+68.0%）28.5 个百分点，次日二级市场直接一字涨停封板。',
          isKeyMetric: true,
        },
      ],
    },
  },
  {
    code: '000725',
    name: '京东方A',
    pinyin: 'JDFA',
    exchange: 'SZ',
    board: '主板',
    industry: '电子',
    concepts: ['面板龙头', 'OLED', '重大资产重组停牌'],
    basePrice: 4.35,
    twoYearHigh: 5.4,
    baseVol: 410_000_000,
    seed: 725,
    archetype: 'suspended_today',
    peTtm: 28.4,
    pb: 1.25,
    dividendYield: 1.1,
    revenueGrowth: 8.6,
    profitGrowth: 42.0,
    consensusProfitGrowth: null,
    marketCapBillion: 1620,
    turnoverRate: null,
  },
  {
    code: '600360',
    name: '*ST华微',
    pinyin: 'STHW',
    exchange: 'SH',
    board: '主板',
    industry: '电子',
    concepts: ['功率半导体', '风险警示'],
    basePrice: 4.6,
    twoYearHigh: 8.9,
    baseVol: 19_000_000,
    seed: 600360,
    archetype: 'downtrend_st',
    isST: true,
    isLossMaking: true,
    peTtm: null,
    pb: 1.9,
    dividendYield: null,
    revenueGrowth: -14.2,
    profitGrowth: -68.5,
    consensusProfitGrowth: null,
    marketCapBillion: 38,
    turnoverRate: 2.35,
  },
];

/** 导出全部内置 A 股数据 */
export const A_SHARES_STOCKS: StockInfo[] = BLUEPRINTS.map((bp) => {
  const bars = buildBars(bp);
  const lastBar = bars[bars.length - 1];
  const prevBar = bars[bars.length - 2];
  const filings: StockFiling[] = bp.filingSpec
    ? [
        {
          id: `filing-${bp.code}-1`,
          stockCode: bp.code,
          title: bp.filingSpec.title,
          type: bp.filingSpec.type,
          publishDate: TRADING_DATES[TRADING_DATES.length - 1 - bp.filingSpec.publishDayOffsetFromEnd],
          period: bp.filingSpec.period,
          source: '巨潮资讯网（模拟披露库）',
          actualProfitGrowth: bp.filingSpec.actualProfitGrowth,
          consensusProfitGrowth: bp.filingSpec.consensusProfitGrowth,
          forecastUpperGrowth: bp.filingSpec.forecastUpperGrowth,
          paragraphs: bp.filingSpec.paragraphs.map((p, idx) => ({
            id: `para-${bp.code}-${idx + 1}`,
            section: p.section,
            text: p.text,
            isKeyMetric: p.isKeyMetric,
          })),
        },
      ]
    : [
        {
          id: `filing-${bp.code}-default`,
          stockCode: bp.code,
          title: `${bp.name} 2025年年度报告摘要与分红说明`,
          type: '分红公告',
          publishDate: TRADING_DATES[TRADING_DATES.length - 45],
          period: '2025年报',
          source: '巨潮资讯网（模拟披露库）',
          actualProfitGrowth: bp.profitGrowth ?? undefined,
          consensusProfitGrowth: bp.consensusProfitGrowth,
          paragraphs: [
            {
              id: `para-${bp.code}-default-1`,
              section: '核心经营概况',
              text: `${bp.name} 报告期主营业务保持稳健，营收同比 ${bp.revenueGrowth !== null ? `${bp.revenueGrowth > 0 ? '+' : ''}${bp.revenueGrowth}%` : '--'}，归母净利润同比 ${bp.profitGrowth !== null ? `${bp.profitGrowth > 0 ? '+' : ''}${bp.profitGrowth}%` : '--'}，股息率约 ${bp.dividendYield ?? '--'}%。`,
              isKeyMetric: true,
            },
          ],
        },
      ];

  // 严格无歧义简称白名单（严禁截取"电力/银行/国际/中国/股份"等通用行业词造成全局误匹配）
  const EXPLICIT_ALIASES: Record<string, string[]> = {
    '600011': ['华能'],
    '600886': ['国投'],
    '600900': ['长电', '长江电'],
    '601398': ['工行'],
    '601088': ['神华'],
    '600887': ['伊利'],
    '600585': ['海螺'],
    '600023': ['浙能'],
    '600660': ['福耀'],
    '300760': ['迈瑞'],
    '600690': ['海尔'],
    '600309': ['万华'],
    '300308': ['旭创', '中际'],
    '603195': ['公牛'],
    '000725': ['京东方'],
    '600360': ['华微', 'ST华微'],
  };
  const autoAliases = EXPLICIT_ALIASES[bp.code] ?? [];

  return {
    code: bp.code,
    name: bp.name,
    aliases: Array.from(new Set(autoAliases)),
    pinyin: bp.pinyin,
    exchange: bp.exchange,
    board: bp.board,
    industry: bp.industry,
    concepts: bp.concepts,
    isST: Boolean(bp.isST),
    isLossMaking: Boolean(bp.isLossMaking),
    isSuspendedToday: bp.archetype === 'suspended_today',
    isLimitUpToday: bp.archetype === 'limit_up_today',
    peTtm: bp.peTtm,
    pb: bp.pb,
    dividendYield: bp.dividendYield,
    revenueGrowth: bp.revenueGrowth,
    profitGrowth: bp.profitGrowth,
    consensusProfitGrowth: bp.consensusProfitGrowth,
    twoYearHigh: bp.twoYearHigh,
    marketCapBillion: bp.marketCapBillion,
    turnoverRate: bp.turnoverRate,
    bars,
    intraday:
      bp.archetype === 'suspended_today'
        ? []
        : buildIntraday(prevBar.close, lastBar.close, bp.baseVol, bp.seed, bp.archetype === 'limit_up_today'),
    filings,
  };
});

export const STOCK_MAP: Record<string, StockInfo> = Object.fromEntries(
  A_SHARES_STOCKS.map((s) => [s.code, s]),
);

/** 未来两周即将披露财报日历（供年报超预期策略专属看板展示） */
export const UPCOMING_FILING_CALENDAR: UpcomingFilingEvent[] = [
  { stockCode: '600887', stockName: '伊利股份', industry: '食品饮料', expectedDate: '2026-11-23', daysLeft: 1, reportType: '年度业绩预告', consensusGrowth: 8.5 },
  { stockCode: '600900', stockName: '长江电力', industry: '电力', expectedDate: '2026-11-24', daysLeft: 2, reportType: '发电量与业绩快报', consensusGrowth: 9.2 },
  { stockCode: '601088', stockName: '中国神华', industry: '煤炭', expectedDate: '2026-11-25', daysLeft: 3, reportType: '年度分红与经营快报', consensusGrowth: 3.0 },
  { stockCode: '600585', stockName: '海螺水泥', industry: '建材', expectedDate: '2026-11-27', daysLeft: 5, reportType: '年度经营说明', consensusGrowth: 4.5 },
  { stockCode: '600023', stockName: '浙能电力', industry: '公用事业', expectedDate: '2026-11-30', daysLeft: 6, reportType: '业绩快报', consensusGrowth: 12.0 },
];

export const ALL_INDUSTRIES: string[] = Array.from(new Set(A_SHARES_STOCKS.map((s) => s.industry)));
