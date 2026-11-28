import type { FinancialSnapshot, KlineAnnotation, KlineBar, SignalItem, SimOrder, SimPosition,
  StockInfo, Strategy, StrategyLedger, UserNote, WatchlistGroup } from '../types';
import { BLUECHIP_POOL_CODES, readFinancialSnapshots, readQualityStockPool } from '../data/financialPool';
import { awaitingCloseConfirmation } from '../data/dailyRows';
import { marketCode, readDailySeries, type Frame } from '../data/quoteFeed';
import { calcAffordableShares, calcBuyFee, calcSellFee, evaluateLedger } from './strategyEngine';
import { screenRealBoxStocks } from './realBoxScreener';

export interface RealQuoteMark {
  code: string;
  name: string;
  price: number;
  date: string;
  changePct: number | null;
  source: NonNullable<StockInfo['dailyProvider']>;
}

export interface StrategyScanWatchItem {
  code: string;
  name: string;
  price: number | null;
  changePct: number | null;
  distToBreakoutPct: number | null;
  boxUpper: number | null;
  summaryReason: string;
}

export interface StrategyScanReport {
  strategyId: string;
  scannedAt: string;
  dataDate: string;
  scannedCount: number;
  breakoutCount: number;
  watchingCount: number;
  unavailableCount: number;
  filledOrdersCount: number;
  summary: string;
  topWatching: StrategyScanWatchItem[];
}

/** 按北京时间判断运行中的真实箱体策略此刻是否需要自动扫盘（保证幂等不刷接口） */
export function shouldAutoScanStrategy(strategy: Strategy, now = new Date(), hasPositions = false): boolean {
  if (strategy.status !== 'running' && !(strategy.status === 'paused' && hasPositions)) return false;
  if (strategy.kind !== 'box_breakout' && !hasPositions) return false;

  // 换算至东八区（Asia/Shanghai，无夏令时）
  const cnMs = now.getTime() + 8 * 3600_000;
  const cn = new Date(cnMs);
  const day = cn.getUTCDay(); // 0=周日, 6=周六
  if (day === 0 || day === 6) return false;

  const mins = cn.getUTCHours() * 60 + cn.getUTCMinutes();
  const lastMs = Date.parse(strategy.lastScanAt ?? '');
  if (!Number.isFinite(lastMs)) return true;
  if (mins >= 15 * 60 + 5) {
    const closeAnchorUtc = Date.UTC(cn.getUTCFullYear(), cn.getUTCMonth(), cn.getUTCDate(), 7, 5, 0); // 15:05 CST = 07:05 UTC
    return lastMs < closeAnchorUtc;
  }
  const inSession = (mins >= 570 && mins <= 690) || (mins >= 780 && mins <= 900);
  return inSession && strategy.rules.scanFrequency === 'intraday_15m' && now.getTime() - lastMs >= 15 * 60_000;
}

const money = (n: number) => Number(n.toFixed(2));
const seedNotes = new Set(['note-init-1', 'note-init-2']);

interface LegacyState {
  demoSeedPurgedV1?: boolean;
  demoSeedPurgedV2?: boolean;
  ledgers?: Record<string, StrategyLedger>;
  strategies?: Strategy[];
  signals?: SignalItem[];
  notes?: UserNote[];
  annotationsByStock?: Record<string, KlineAnnotation[]>;
}

function isSeedAnnotation(a: KlineAnnotation & { quoteSource?: string; dataSource?: string }) {
  if (a.quoteSource === 'tencent' || a.dataSource === 'tencent') return false;
  if (a.source === 'user' || (a.stockCode !== '600011' && a.stockCode !== '600900')) return false;
  if (a.id.startsWith('ai-box-')) return true;
  return a.source === 'ai' && (
    a.id === 'ann-box-' + a.stockCode + '-50' && a.endDate === '2026-11-19' ||
    a.id === 'ann-breakout-' + a.stockCode && a.date === '2026-11-20'
  );
}

/** 一次性升级清洗：旧版模拟盘与扫盘全部来自离线样本引擎，升级至真实行情盯市时重置账本与模拟信号，完整保留用户策略、自选、自写笔记与偏好。 */
export function sanitizeLegacyDemoState<T extends LegacyState>(state: T): T & { demoSeedPurgedV1: boolean; demoSeedPurgedV2: boolean } {
  if (state.demoSeedPurgedV2) return state as T & { demoSeedPurgedV1: boolean; demoSeedPurgedV2: boolean };
  const next = { ...state, demoSeedPurgedV1: true, demoSeedPurgedV2: true };
  if (state.ledgers) next.ledgers = Object.fromEntries(Object.entries(state.ledgers).map(([id, ledger]) => [
    id, { ...ledger, cash: ledger.initialCapital, positions: [], orders: [], equityHistory: [] },
  ]));
  if (state.strategies) next.strategies = state.strategies.map(s => ({ ...s, lastScanAt: undefined }));
  if (state.signals) next.signals = [];
  if (state.notes) next.notes = state.notes.filter(n => !seedNotes.has(n.id));
  if (state.annotationsByStock) next.annotationsByStock = Object.fromEntries(Object.entries(state.annotationsByStock)
    .map(([code, annotations]) => [code, annotations.filter(a => !isSeedAnnotation(a))]).filter(([, rows]) => rows.length));
  return next;
}

function validBar(b: KlineBar) {
  const stamp = Date.parse(b.date + 'T00:00:00Z');
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === b.date &&
    [b.open, b.high, b.low, b.close].every(p => Number.isFinite(p) && p > 0) &&
    b.low <= Math.min(b.open, b.close) && b.high >= Math.max(b.open, b.close) &&
    Number.isFinite(b.volume) && b.volume >= 0;
}

const traded = (b: KlineBar) => validBar(b) && !b.isSuspended && b.volume > 0;

function validSeries(bars: KlineBar[]) {
  return bars.length > 0 && bars.every((b, i) => validBar(b) && (i === 0 || b.date > bars[i - 1].date));
}

function quoteFor(stock: StockInfo): RealQuoteMark | undefined {
  const last = stock.bars.at(-1);
  if (!last || !traded(last) || stock.isSuspendedToday) return;
  const previous = stock.bars.slice(0, -1).filter(traded).at(-1);
  return { code: stock.code, name: stock.name, date: last.date, price: last.close, source: stock.dailyProvider??'tencent',
    changePct: previous ? (last.close / previous.close - 1) * 100 : null };
}

function onePriceLimit(stock: StockInfo, mark: RealQuoteMark, direction: number) {
  const b = stock.bars.at(-1)!;
  const threshold = ['科创板', '创业板'].includes(stock.board) ? 19.5 : stock.isST ? 4.5 : 9.5;
  return b.high === b.low && mark.changePct !== null && mark.changePct * direction >= threshold;
}

export function manualQuote(frame: Frame, query: string, side?: 'buy' | 'sell'): RealQuoteMark {
  if (frame.source !== 'tencent' || frame.cached || frame.stock.dailyProvider || frame.quoteDateConfirmed===false || !marketCode(frame.stock.code) ||
      (marketCode(query) && query !== frame.stock.code) || (frame.daily && frame.daily.adjustment !== 'none') ||
      frame.date !== frame.stock.bars.at(-1)?.date || !validSeries(frame.stock.bars)) {
    throw Error('未取得与标的匹配的最新未复权行情，本次未成交');
  }
  const quote = quoteFor(frame.stock);
  if (!quote) throw Error('该标的停牌或无有效成交价，本次未成交');
  if (side && onePriceLimit(frame.stock, quote, side === 'buy' ? 1 : -1)) {
    throw Error(side === 'buy' ? '一字涨停，本次未买入' : '一字跌停，本次未卖出');
  }
  return quote;
}

function sellableShares(ledger: StrategyLedger, position: SimPosition, date: string) {
  if (date <= position.buyDate) return 0;
  const locked = ledger.orders.filter(o => o.stockCode === position.stockCode && o.status === 'filled' &&
    o.side === 'buy' && o.date >= date).reduce((sum, o) => sum + o.shares, 0);
  return Math.max(0, position.shares - locked);
}

function remainingPosition(ledger: StrategyLedger, pos: SimPosition, sold: number, date: string, rules: Strategy['rules']) {
  const shares = pos.shares - sold;
  if (!shares) return { ...pos, shares: 0, buyFee: 0 };
  // A sale clears all eligible shares. Only today's purchases can remain.
  const buys = ledger.orders.filter(o => o.stockCode === pos.stockCode && o.status === 'filled' && o.side === 'buy' && o.date === date);
  const buyPrice = buys.reduce((sum, o) => sum + o.amount, 0) / shares;
  return { ...pos, shares, buyDate: date, buyPrice, buyFee: money(buys.reduce((sum,o) => sum + o.fee, 0)),
    peakPrice: Math.max(...buys.map(o => o.price)), stopLossPrice: money(buyPrice * (1 - rules.stopLossPct / 100)),
    targetSellDaysLeft: rules.holdingTradingDays };
}

function latestLedgerDate(ledger: StrategyLedger) {
  return [ledger.equityHistory.at(-1)?.date ?? '', ...ledger.positions.map(p => p.buyDate),
    ...ledger.orders.filter(o => o.status === 'filled').map(o => o.date)].reduce((latest, date) => date > latest ? date : latest, '');
}

type BarsByCode = Record<string, KlineBar[]>;
// Retain the entry evidence of a legacy position-only lot when the risk engine closes it.
type Entry = Pick<SimPosition, 'stockCode' | 'buyDate' | 'buyPrice' | 'shares' | 'buyFee'>;
type SoldLot = SimOrder & { entry?: Entry };
function missingEntry(ledger: StrategyLedger, p: SimPosition): Entry | undefined {
  if (ledger.orders.some(o => o.stockCode === p.stockCode && (o as SoldLot).entry?.buyDate === p.buyDate ||
    o.status === 'filled' && o.side === 'buy' && o.stockCode === p.stockCode && o.date === p.buyDate)) return;
  return { stockCode: p.stockCode, shares: p.shares, buyFee: p.buyFee, buyDate: p.buyDate, buyPrice: p.buyPrice };
}
interface ReplayInput { ledger: StrategyLedger; stockBarsByCode: BarsByCode; hs300Bars: KlineBar[] }

export function rebuildRealEquityHistory({ ledger, stockBarsByCode, hs300Bars }: ReplayInput): StrategyLedger['equityHistory'] {
  const fills = ledger.orders.filter(o => o.status === 'filled').slice().reverse();
  // Older ledgers can contain an open lot with its entry recorded only on the position.
  const events = fills.map(o => ({ code: o.stockCode, date: o.date, price: o.price,
    shares: o.side === 'buy' ? o.shares : -o.shares, cash: (o.side === 'buy' ? -o.amount : o.amount) - o.fee }));
  const entries = [...ledger.positions.filter(p => missingEntry(ledger, p)), ...fills.flatMap(o => (o as SoldLot).entry ?? [])];
  for (const p of entries) {
    if (!fills.some(o => o.side === 'buy' && o.stockCode === p.stockCode && o.date === p.buyDate)) {
      events.push({ code: p.stockCode, date: p.buyDate, price: p.buyPrice, shares: p.shares, cash: -p.buyPrice * p.shares - p.buyFee });
    }
  }
  if (!events.length) return [];
  events.sort((a, b) => a.date.localeCompare(b.date));
  const start = events[0].date;
  const codes = new Set(events.map(e => e.code));
  const calendar = new Set<string>();
  const closes = new Map<string, Map<string, number>>();
  for (const code of codes) {
    const prices = new Map<string, number>();
    for (const bar of stockBarsByCode[code] ?? []) {
      if (!validBar(bar)) continue;
      calendar.add(bar.date);
      if (traded(bar)) prices.set(bar.date, bar.close);
    }
    closes.set(code, prices);
  }
  const index = new Map<string, number>();
  for (const bar of hs300Bars) {
    if (validBar(bar)) { index.set(bar.date, bar.close); calendar.add(bar.date); }
  }
  const indexDates = [...index.keys()].sort();
  const baseDate = indexDates.filter(d => d <= start).at(-1) ?? indexDates[0];
  const base = index.get(baseDate);
  let indexClose = base;
  let cash = ledger.initialCapital;
  let cursor = 0;
  const holdings = new Map<string, number>();
  const lastPrices = new Map<string, number>();
  const history: StrategyLedger['equityHistory'] = [];
  for (const day of [...calendar].sort()) {
    indexClose = index.get(day) ?? indexClose;
    if (day < start) continue;
    // Also settle fills preceding the available quote window.
    while (cursor < events.length && events[cursor].date <= day) {
      const e = events[cursor++];
      const quantity = (holdings.get(e.code) ?? 0) + e.shares;
      if (quantity < 0) return []; // An orphan sale has no auditable opening basis.
      holdings.set(e.code, quantity);
      if (e.shares > 0) lastPrices.set(e.code, e.price);
      cash = money(cash + e.cash);
    }
    let value = cash;
    for (const [code, shares] of holdings) {
      const price = closes.get(code)?.get(day) ?? lastPrices.get(code)!;
      lastPrices.set(code, price);
      value += price * shares;
    }
    history.push({ date: day, totalValue: money(value), returnPct: money((value / ledger.initialCapital - 1) * 100),
      hs300Pct: base && indexClose ? money((indexClose / base - 1) * 100) : null });
  }
  // Seed removal can leave a mixed legacy cash balance or an unmatched fill. Preserve the
  // user's stored balance and omit a curve that cannot be reconciled to the actual ledger.
  if (cursor !== events.length || money(cash - ledger.cash) !== 0) return [];
  const actual = new Map<string, number>();
  for (const p of ledger.positions) actual.set(p.stockCode, (actual.get(p.stockCode) ?? 0) + p.shares);
  for (const code of codes) if ((holdings.get(code) ?? 0) !== (actual.get(code) ?? 0)) return [];
  return history;
}

function verifiedReplay(input: ReplayInput) {
  const history = rebuildRealEquityHistory(input);
  const previous = input.ledger.equityHistory;
  const end = history.at(-1)?.date;
  if (!end || end < latestLedgerDate(input.ledger)) return undefined;
  if (!previous.length) return history;
  const benchmarks = new Map(previous.map(point => [point.date, point.hs300Pct]));
  return [
    ...previous.filter(point => point.date < history[0].date),
    ...history.map(point => point.hs300Pct === null
      ? { ...point, hs300Pct: benchmarks.get(point.date) ?? null } : point),
  ];
}

const earningsReason = '尚未接入披露前机构一致预期数据源，本次仅核查存量持仓，不产生模拟买入';
interface ScanInput {
  strategy: Strategy; ledger: StrategyLedger; stocks: StockInfo[]; financials: Record<string, FinancialSnapshot>;
  enableFees: boolean; existingSignals: SignalItem[]; hs300Bars?: KlineBar[]; candidateCodes?: string[];
  stockBarsByCode?: BarsByCode;
}

export function executeRealStrategyScan({ strategy, ledger, stocks, financials, enableFees, existingSignals,
  hs300Bars = [], candidateCodes = stocks.map(s => s.code), stockBarsByCode }: ScanInput) {
  stocks = stocks.filter(s => validSeries(s.bars));
  const byCode = new Map(stocks.map(s => [s.code, s]));
  const quotes: Record<string, RealQuoteMark> = {};
  for (const stock of stocks) {
    const quote = quoteFor(stock);
    if (quote) quotes[stock.code] = quote;
  }
  const unavailable = new Set<string>();
  const newSignals: SignalItem[] = [];
  const skippedReason = strategy.kind === 'earnings_surprise' ? earningsReason : undefined;
  const scannedAt = new Date().toISOString();
  const latestQuoteDate = Object.values(quotes).map((q) => q.date).sort().at(-1) ?? '';
  if (strategy.status !== 'running' && strategy.status !== 'paused') {
    const summary = '策略未运行';
    return {
      nextLedger: ledger,
      newSignals,
      skippedReason,
      unavailableCodes: [],
      summary,
      scanReport: {
        strategyId: strategy.id,
        scannedAt,
        dataDate: latestQuoteDate,
        scannedCount: 0,
        breakoutCount: 0,
        watchingCount: 0,
        unavailableCount: 0,
        filledOrdersCount: 0,
        summary,
        topWatching: [],
      } satisfies StrategyScanReport,
    };
  }
  let scannedCount = 0;
  let breakoutCount = 0;
  let watchingCount = 0;
  let filledOrdersCount = 0;
  let topWatching: StrategyScanWatchItem[] = [];
  const rules = strategy.rules;
  const positions: SimPosition[] = [];
  const orders = [...ledger.orders];
  let cash = ledger.cash;
  function order(mark: RealQuoteMark, side: SimOrder['side'], status: SimOrder['status'], shares: number, fee: number, reason: string): SimOrder {
    return { id: [strategy.id, mark.code, mark.date, side].join(':'), strategyId: strategy.id, strategyVersion: strategy.version,
      stockCode: mark.code, stockName: mark.name, date: mark.date, price: mark.price, side, status, shares,
      amount: money(mark.price * shares), fee, reason };
  }
  function signal(o: SimOrder, kind: SignalItem['kind'], followed = false) {
    newSignals.push({ id: 'sig:' + o.id, strategyId: strategy.id, strategyName: strategy.name, stockCode: o.stockCode,
      stockName: o.stockName, kind, title: o.stockName + (kind === 'buy' ? ' 模拟买入' : ' 风控卖出'),
      evidenceText: o.reason, triggerPrice: o.price, triggerDate: o.date, createdAt: o.date,
      read: false, realFollowed: followed, isUrgent: followed });
  }
  const handled = (q: RealQuoteMark, side: SimOrder['side']) =>
    orders.some(o => o.strategyId === strategy.id && o.stockCode === q.code && o.date === q.date && o.side === side);
  const minimumDate = latestLedgerDate(ledger);
  for (const original of ledger.positions) {
    const stock = byCode.get(original.stockCode);
    const q = quotes[original.stockCode];
    if (!stock || !q || q.date < minimumDate) {
      unavailable.add(original.stockCode);
      positions.push(original);
      continue;
    }
    if (stock.bars.at(-1)!.high === stock.bars.at(-1)!.low && q.changePct === null) {
      unavailable.add(q.code);
      positions.push(original);
      continue;
    }
    const heldBars = stock.bars.filter(b => traded(b) && b.date > original.buyDate && b.date <= q.date);
    const pos = { ...original, peakPrice: Math.max(original.peakPrice, original.buyPrice, ...heldBars.map(b => b.close)) };
    if (rules.holdingTradingDays !== undefined) pos.targetSellDaysLeft = Math.max(0, rules.holdingTradingDays - heldBars.length);
    let reason = '';
    let kind: SignalItem['kind'] = 'sell';
    if (q.price <= pos.stopLossPrice || (pos.boxLower !== undefined && q.price < pos.boxLower)) {
      reason = q.price <= pos.stopLossPrice ? '触发固定止损' : '收盘跌破箱体下沿';
      kind = 'stop_loss';
    } else if (pos.targetSellDaysLeft === 0) {
      reason = '持有交易日已到期';
      kind = 'countdown_due';
    } else if (rules.takeProfitTriggerPct !== undefined && rules.takeProfitDrawdownPct !== undefined &&
      pos.peakPrice >= pos.buyPrice * (1 + rules.takeProfitTriggerPct / 100) &&
      q.price <= pos.peakPrice * (1 - rules.takeProfitDrawdownPct / 100)) reason = '触发移动止盈';
    const available = sellableShares(ledger, pos, q.date);
    if (!reason || !available || handled(q, 'sell')) { positions.push(pos); continue; }
    if (onePriceLimit(stock, q, -1)) {
      orders.unshift(order(q, 'sell', 'pending_limit_down', 0, 0, reason + '，跌停待卖'));
      positions.push(pos);
      continue;
    }
    const sell: SoldLot = order(q, 'sell', 'filled', available, calcSellFee(available * q.price, enableFees), reason);
    sell.entry = missingEntry(ledger, pos);
    const remaining = remainingPosition(ledger, pos, available, q.date, rules);
    if (remaining.shares) positions.push(remaining);
    const cost = pos.buyPrice * pos.shares + pos.buyFee - remaining.buyPrice * remaining.shares - remaining.buyFee;
    sell.pnlAmount = money(sell.amount - sell.fee - cost);
    sell.pnlPct = money(sell.pnlAmount / cost * 100);
    sell.realFollowed = pos.realFollowed;
    cash = money(cash + sell.amount - sell.fee);
    orders.unshift(sell);
    filledOrdersCount += 1;
    signal(sell, kind, pos.realFollowed);
  }
  if (strategy.kind === 'box_breakout' && strategy.status === 'running') {
    const candidates = [...new Set(candidateCodes)].sort().flatMap(code => {
      if (!quotes[code]) { unavailable.add(code); return []; }
      const stock = byCode.get(code)!;
      const last = stock.bars.at(-1)!;
      if (last.high === last.low && quotes[code].changePct === null) { unavailable.add(code); return []; }
      return [stock];
    });
    scannedCount = candidates.length;
    const stats = evaluateLedger({ ...ledger, cash, positions }, quotes, { strictReal: true });
    const screenSummary = screenRealBoxStocks(strategy, candidates, financials);
    breakoutCount = screenSummary.counts.breakout;
    watchingCount = screenSummary.counts.watching;
    topWatching = screenSummary.items
      .filter((item) => item.status === 'watching')
      .slice(0, 3)
      .map((item) => ({
        code: item.stockCode,
        name: item.stockName,
        price: item.latestPrice,
        changePct: item.changePct,
        distToBreakoutPct: item.distToBreakoutPct,
        boxUpper: item.boxUpper,
        summaryReason: item.summaryReason,
      }));
    const items = screenSummary.items;
    for (const item of items) {
      const q = quotes[item.stockCode];
      if (item.status !== 'breakout' || q.date < minimumDate || handled(q, 'buy') || handled(q, 'sell') ||
        positions.some(p => p.stockCode === q.code) || existingSignals.some(s => s.strategyId === strategy.id &&
          s.kind === 'buy' && s.stockCode === q.code && s.triggerDate === q.date)) continue;
      if (positions.length >= rules.maxPositions) {
        orders.unshift(order(q, 'buy', 'skipped_no_cash', 0, 0, '已达持仓上限'));
        continue;
      }
      if (onePriceLimit(item.stock, q, 1)) {
        orders.unshift(order(q, 'buy', 'skipped_limit_up', 0, 0, '一字涨停，无法买入'));
        continue;
      }
      if (stats.hasIncompleteQuotes) continue;
      const shares = calcAffordableShares(Math.min(cash, stats.totalValue * rules.positionSizePct / 100), q.price, enableFees);
      if (!shares) {
        orders.unshift(order(q, 'buy', 'skipped_no_cash', 0, 0, '可用预算不足一手及佣金'));
        continue;
      }
      const reason = '箱体上沿 ' + (item.boxUpper ?? '--') + '，振幅 ' + (item.boxAmplitudePct?.toFixed(2) ?? '--') +
        '%，量比 ' + (item.volumeRatio?.toFixed(2) ?? '--') + ' 倍';
      const buy = order(q, 'buy', 'filled', shares, calcBuyFee(shares * q.price, enableFees), reason);
      cash = money(cash - buy.amount - buy.fee);
      orders.unshift(buy);
      filledOrdersCount += 1;
      positions.push({ id: 'pos:' + buy.id, strategyId: strategy.id, strategyVersion: strategy.version,
        stockCode: q.code, stockName: q.name, buyDate: q.date, buyPrice: q.price, shares, buyFee: buy.fee,
        peakPrice: q.price, stopLossPrice: money(q.price * (1 - rules.stopLossPct / 100)), boxLower: item.boxLower ?? undefined,
        realFollowed: false, buyReason: reason });
      signal(buy, 'buy');
    }
  }
  const nextLedger = { ...ledger, cash, positions, orders };
  const bars = stockBarsByCode ?? Object.fromEntries(stocks.map(s => [s.code, s.bars]));
  if (latestQuoteDate >= minimumDate && Object.keys(quotes).length && ledgerCodes({ [strategy.id]: nextLedger }).every(code => bars[code])) {
    nextLedger.equityHistory = verifiedReplay({ ledger: nextLedger, stockBarsByCode: bars, hs300Bars }) ?? ledger.equityHistory;
  }
  const summary = skippedReason ?? (
    filledOrdersCount > 0
      ? `${strategy.name}新增 ${filledOrdersCount} 笔模拟成交`
      : `${strategy.name}已扫 ${scannedCount} 只（突破 ${breakoutCount} / 蓄势 ${watchingCount}），新增 0 笔模拟成交`
  );
  const scanReport: StrategyScanReport = {
    strategyId: strategy.id,
    scannedAt,
    dataDate: latestQuoteDate,
    scannedCount,
    breakoutCount,
    watchingCount,
    unavailableCount: unavailable.size,
    filledOrdersCount,
    summary,
    topWatching,
  };
  return { nextLedger, newSignals, skippedReason, unavailableCodes: [...unavailable], summary, scanReport };
}

type Ledgers = Record<string, StrategyLedger>;
export interface SimulationScanRequest {
  strategies: Strategy[]; ledgers: Ledgers; existingSignals: SignalItem[]; watchlists: WatchlistGroup[]; enableFees: boolean;
}
type FrameReader = (code: string, mode: 'none', period: 'day') => Promise<Frame>;
const noQuotes = '当前未能取得真实腾讯行情，本次未记账，请检查网络后重试。';

function ledgerCodes(ledgers: Ledgers) {
  return Object.values(ledgers).flatMap(l => [...l.positions.map(p => p.stockCode),
    ...l.orders.filter(o => o.status === 'filled').map(o => o.stockCode)]);
}

interface ScanCache {
  signal?:AbortSignal;
  allCodes:()=>Promise<string[]>;
  readStocks:(codes:string[])=>Promise<StockInfo[]>;
  writeStocks:(stocks:StockInfo[])=>Promise<void>;
  enrich:(stocks:StockInfo[],strategies:Strategy[],pools:string[][])=>Promise<Record<string,FinancialSnapshot>>;
}
async function readMarket(codes: string[], ledgers: Ledgers, reader: FrameReader, cache?:ScanCache) {
  const firstDates = new Map<string, string>();
  function include(code: string, date: string) {
    if (!firstDates.has(code) || firstDates.get(code)! > date) firstDates.set(code, date);
  }
  for (const ledger of Object.values(ledgers)) {
    for (const p of ledger.positions) include(p.stockCode, p.buyDate);
    for (const o of ledger.orders) {
      if (o.status !== 'filled') continue;
      include(o.stockCode, (o as SoldLot).entry?.buyDate ?? o.date);
    }
  }
  async function history(code: string, bars: KlineBar[], first?: string) {
    if (!first || !bars.length || bars[0].date <= first) return bars;
    const longer = await readDailySeries(code, 'none', 1000).catch(() => null);
    return longer && longer.bars[0].date < bars[0].date && longer.bars.at(-1)?.date === bars.at(-1)?.date ? longer.bars : bars;
  }
  const unique = [...new Set(codes.filter(marketCode))];
  const index=await readDailySeries('sh000300','none',120).catch(()=>null);
  const ref=index?.bars.at(-1)?.date;
  const saved=cache && ref ? await cache.readStocks(unique) : [];
  const fresh=new Map(saved.filter(s=>s.bars.at(-1)?.date===ref && !awaitingCloseConfirmation(s.dailyProvisionalDate)).map(s=>[s.code,s]));
  const fetched:StockInfo[]=[];
  const stocks: StockInfo[] = [];
  let cursor = 0;
  async function worker() {
    while (cursor < unique.length) {
      const code = unique[cursor++];
      try {
        const local=fresh.get(code);
        if(local && validSeries(local.bars)) {stocks.push({...local,bars:await history(code,local.bars,firstDates.get(code))});continue;}
        const f = await reader(code, 'none', 'day');
        if (f.source === 'tencent' && !f.cached && f.stock.code === code && (!f.daily || f.daily.adjustment === 'none') &&
          f.date === f.stock.bars.at(-1)?.date && validSeries(f.stock.bars)) {
          if(cache && f.date===ref) fetched.push(f.stock);
          stocks.push({ ...f.stock, bars: await history(code, f.stock.bars, firstDates.get(code)) });
        }
      } catch { /* Other instruments can still be marked. */ }
    }
  }
  await Promise.all(Array.from({length:Math.min(6,unique.length)},worker));
  if(cache && fetched.length) await cache.writeStocks(fetched);
  const hs300Bars = await history('sh000300', index?.bars ?? [], [...firstDates.values()].sort()[0]);
  const dataDate = [hs300Bars.at(-1)?.date ?? '', ...stocks.map(s => s.bars.at(-1)!.date)].sort().at(-1)!;
  const quotes: Record<string, RealQuoteMark> = {};
  const stockBarsByCode: BarsByCode = {};
  for (const stock of stocks) {
    stockBarsByCode[stock.code] = stock.bars;
    const q = quoteFor(stock);
    if (q && q.date === dataDate) quotes[q.code] = q;
  }
  return { stocks, quotes, dataDate, hs300Bars, stockBarsByCode, unavailableCodes: unique.filter(c => !quotes[c]), indexAvailable: !!index };
}

export async function markRealLedgers(ledgers: Ledgers, reader: FrameReader) {
  const market = await readMarket(ledgerCodes(ledgers), ledgers, reader);
  const equityHistories: Record<string, StrategyLedger['equityHistory']> = {};
  for (const [id, ledger] of Object.entries(ledgers)) {
    // A network error must not replace an already verified history with a cost-only replay.
    if (ledgerCodes({ [id]: ledger }).every(code => market.stockBarsByCode[code])) {
      const verified = verifiedReplay({ ledger, ...market });
      if (verified) equityHistories[id] = verified;
    }
  }
  return { ok: true as const, quotes: market.quotes, equityHistories, dataDate: market.dataDate };
}

export async function resolveStrategyPool(strategy: Strategy, watchlists: WatchlistGroup[], allCodes?:()=>Promise<string[]>, signal?:AbortSignal):Promise<{codes:string[];totalMatched?:number;reportLabel?:string}> {
  const rules = strategy.rules;
  switch (rules.poolPreset) {
    case 'all_a': return {codes:allCodes ? await allCodes() : []};
    case 'bluechip': return {codes:BLUECHIP_POOL_CODES};
    case 'custom': return {codes:rules.customPoolCodes ?? []};
    case 'watchlist': {
      const manual = watchlists.filter((w) => w.kind === 'manual').flatMap((w) => w.stockCodes);
      return {codes:manual};
    }
    case 'quality_a': {
      const off = rules.disabledBlocks ?? [];
      const result = await readQualityStockPool({ limit: 240, signal, excludeLoss: rules.excludeLoss && !off.includes('profit_positive'),
        minProfitGrowthPct: off.includes('profit_growth') ? null : rules.minProfitGrowthPct,
        minRevenueGrowthPct: off.includes('revenue_growth') ? null : rules.minRevenueGrowthPct,
        minRoePct: off.includes('roe') ? null : rules.minRoePct });
      return result;
    }
    default: return {codes:[...BLUECHIP_POOL_CODES, ...(rules.customPoolCodes ?? [])]};
  }
}

export async function scanRealLedgers(request: SimulationScanRequest, reader: FrameReader, cache?:ScanCache) {
  const { ledgers, existingSignals, enableFees, watchlists } = request;
  const strategies = request.strategies.filter(s => ledgers[s.id] && (s.status === 'running' || s.status === 'paused'));
  const warnings: string[] = [];
  const pools = await Promise.all(strategies.map(async s => {
    if(s.kind!=='box_breakout'||s.status!=='running') return [];
    try { return [...new Set((await resolveStrategyPool(s,watchlists,cache?.allCodes,cache?.signal)).codes)]; }
    catch { warnings.push(s.name + '绩优候选池暂不可用'); return []; }
  }));
  const codes = [...new Set(pools.flat())];
  const market=await readMarket([...codes,...ledgerCodes(ledgers)],ledgers,reader,cache);
  const financials=await (cache ? cache.enrich(market.stocks,strategies,pools) : readFinancialSnapshots(codes)).catch(()=>{warnings.push('东方财富财报暂不可用');return {};});
  const activeCodes = new Set([...codes, ...strategies.flatMap(s => ledgers[s.id].positions.map(p => p.stockCode))]);
  if (!Object.keys(market.quotes).some(c => activeCodes.has(c))) {
    const skippedReason = strategies.some(s => s.kind === 'earnings_surprise') ? earningsReason : undefined;
    const summary = !activeCodes.size && skippedReason ? skippedReason : [skippedReason, noQuotes].filter(Boolean).join('。');
    return { ok: false as const, error: noQuotes, summary, unavailableCodes: market.unavailableCodes };
  }
  // A fresh uncached request confirms connectivity even when readFrame served its short-lived memory cache.
  if (!market.indexAvailable) {
    const code = Object.keys(market.quotes).find(c => activeCodes.has(c))!;
    const live = await readDailySeries(code, 'none', 2).catch(() => null);
    const last = live?.bars.at(-1);
    if (!last || last.date !== market.dataDate || last.close !== market.quotes[code].price) {
      return { ok: false as const, error: noQuotes, summary: noQuotes, unavailableCodes: [...activeCodes] };
    }
  }
  const nextLedgers: Ledgers = { ...ledgers };
  const reports: Record<string, StrategyScanReport> = {};
  const newSignals: SignalItem[] = [];
  const summaries: string[] = [];
  const unavailable = new Set(market.unavailableCodes);
  const acceptedStocks = market.stocks.filter(s => !!market.quotes[s.code]);
  for (const [i, strategy] of strategies.entries()) {
    const result = executeRealStrategyScan({ strategy, ledger: ledgers[strategy.id], stocks: acceptedStocks,
      financials, candidateCodes: pools[i], existingSignals, enableFees, hs300Bars: market.hs300Bars, stockBarsByCode: market.stockBarsByCode });
    nextLedgers[strategy.id] = result.nextLedger;
    reports[strategy.id] = result.scanReport;
    for (const code of result.unavailableCodes) unavailable.add(code);
    newSignals.push(...result.newSignals);
    summaries.push(result.summary);
  }
  if (unavailable.size) warnings.push('行情缺失 ' + [...unavailable].join('、'));
  return { ok: true as const, ledgers: nextLedgers, reports, newSignals, quotes: market.quotes, unavailableCodes: [...unavailable],
    summary: [...summaries, ...warnings].join('。'), dataDate: market.dataDate, scannedAt: new Date().toISOString() };
}

function updateManualEquity(ledger: StrategyLedger, quote: RealQuoteMark, existing: Record<string, RealQuoteMark>) {
  const marks = { ...existing, [quote.code]: quote };
  if (ledger.positions.some(p => marks[p.stockCode]?.date !== quote.date)) return;
  const stats = evaluateLedger(ledger, marks, { strictReal: true });
  if (stats.hasIncompleteQuotes) return;
  const sameDay = ledger.equityHistory.find(h => h.date === quote.date);
  ledger.equityHistory = [...ledger.equityHistory.filter(h => h.date < quote.date), {
    date: quote.date, totalValue: stats.totalValue, returnPct: stats.returnPct, hs300Pct: sameDay?.hs300Pct ?? null,
  }];
}

/** 按真实腾讯行情价手动模拟建仓（自动套用当前策略的止损线与费用规则） */
export function executeManualSimBuy(params: {
  strategy: Strategy;
  ledger: StrategyLedger;
  quote: RealQuoteMark;
  requestedShares?: number;
  enableFees: boolean;
  existingQuotes?: Record<string, RealQuoteMark>;
}): { ok: true; nextLedger: StrategyLedger; order: SimOrder; signal: SignalItem } | { ok: false; error: string } {
  const { strategy, ledger, quote, requestedShares, enableFees, existingQuotes = {} } = params;
  if (strategy.status === 'archived') return { ok: false, error: '已归档账本为只读状态' };
  if (quote.date < latestLedgerDate(ledger)) return { ok: false, error: '行情早于账本最新记录日' };
  if (!Number.isFinite(quote.price) || quote.price <= 0) {
    return { ok: false, error: '未获取到有效真实成交价' };
  }
  const existingPos = ledger.positions.find((p) => p.stockCode === quote.code);
  if (!existingPos && ledger.positions.length >= strategy.rules.maxPositions) {
    return { ok: false, error: `当前账本已达最大持仓上限（${strategy.rules.maxPositions} 只）` };
  }

  let shares = 0;
  if (requestedShares !== undefined) {
    if (!Number.isSafeInteger(requestedShares) || requestedShares < 100 || requestedShares % 100 !== 0) {
      return { ok: false, error: 'A 股买入数量须为 100 股的正整数倍' };
    }
    shares = requestedShares;
  } else {
    const quotesMap = { ...existingQuotes, [quote.code]: quote };
    const stats = evaluateLedger(ledger, quotesMap, { strictReal: true });
    if (stats.hasIncompleteQuotes || ledger.positions.some(p => quotesMap[p.stockCode]?.date !== quote.date)) return { ok: false, error: '部分持仓缺少行情，请填写买入股数' };
    const budget = Math.min(ledger.cash, (stats.totalValue * strategy.rules.positionSizePct) / 100);
    shares = calcAffordableShares(budget, quote.price, enableFees);
  }
  if (shares < 100) {
    return { ok: false, error: '可用现金不足一手（100股）及交易费用' };
  }
  const amount = money(shares * quote.price);
  const fee = calcBuyFee(amount, enableFees);
  if (amount + fee > ledger.cash + 0.001) {
    return { ok: false, error: `可用现金 ¥${ledger.cash.toFixed(2)} 不足支付 ¥${(amount + fee).toFixed(2)}` };
  }

  const orderId = `manual:${strategy.id}:${quote.code}:${Date.now()}:${ledger.orders.length}:buy`;
  const reason = `手动模拟建仓（${quote.date} 真实腾讯价 ¥${quote.price.toFixed(2)}，止损 -${strategy.rules.stopLossPct}%）`;
  const order: SoldLot = {
    id: orderId,
    strategyId: strategy.id,
    strategyVersion: strategy.version,
    stockCode: quote.code,
    stockName: quote.name,
    date: quote.date,
    price: quote.price,
    side: 'buy',
    status: 'filled',
    shares,
    amount,
    fee,
    reason,
  };

  if (existingPos) order.entry = missingEntry(ledger, existingPos);
  let nextPositions: SimPosition[];
  if (existingPos) {
    const totalShares = existingPos.shares + shares;
    const avgCost = (existingPos.buyPrice * existingPos.shares + amount) / totalShares;
    nextPositions = ledger.positions.map((p) =>
      p.stockCode === quote.code
        ? {
            ...p,
            shares: totalShares,
            buyPrice: avgCost,
            buyFee: money(p.buyFee + fee),
            peakPrice: Math.max(p.peakPrice, quote.price),
            stopLossPrice: money(avgCost * (1 - strategy.rules.stopLossPct / 100)),
          }
        : p,
    );
  } else {
    nextPositions = [
      ...ledger.positions,
      {
        id: `pos:${orderId}`,
        strategyId: strategy.id,
        strategyVersion: strategy.version,
        stockCode: quote.code,
        stockName: quote.name,
        buyDate: quote.date,
        buyPrice: quote.price,
        shares,
        buyFee: fee,
        peakPrice: quote.price,
        stopLossPrice: money(quote.price * (1 - strategy.rules.stopLossPct / 100)),
        realFollowed: false,
        buyReason: reason,
      },
    ];
  }

  const nextLedger: StrategyLedger = {
    ...ledger,
    cash: money(ledger.cash - amount - fee),
    positions: nextPositions,
    orders: [order, ...ledger.orders],
  };

  updateManualEquity(nextLedger, quote, existingQuotes);
  const signal: SignalItem = {
    id: `sig:${orderId}`,
    strategyId: strategy.id,
    strategyName: strategy.name,
    stockCode: quote.code,
    stockName: quote.name,
    kind: 'buy',
    title: `${quote.name} 手动模拟买入`,
    evidenceText: reason,
    triggerPrice: quote.price,
    triggerDate: quote.date,
    createdAt: quote.date,
    read: true,
    realFollowed: false,
    isUrgent: false,
  };

  return { ok: true, nextLedger, order, signal };
}

/** 按真实腾讯行情价手动模拟卖出持仓（遵守 A 股 T+1，当日买入需次日可卖） */
export function executeManualSimSell(params: {
  strategy: Strategy;
  ledger: StrategyLedger;
  stockCode: string;
  quote: RealQuoteMark;
  enableFees: boolean;
  existingQuotes?: Record<string, RealQuoteMark>;
}): { ok: true; nextLedger: StrategyLedger; order: SimOrder; signal: SignalItem } | { ok: false; error: string } {
  const { strategy, ledger, stockCode, quote, enableFees, existingQuotes = {} } = params;
  const pos = ledger.positions.find((p) => p.stockCode === stockCode);
  if (!pos) return { ok: false, error: '当前账本未持有该标的' };
  if (strategy.status === 'archived') return { ok: false, error: '已归档账本为只读状态' };
  if (quote.date < latestLedgerDate(ledger)) return { ok: false, error: '行情早于账本最新记录日' };
  if (!Number.isFinite(quote.price) || quote.price <= 0) {
    return { ok: false, error: '未获取到有效真实成交价' };
  }
  if (quote.code !== stockCode) return { ok: false, error: '行情与持仓代码不一致' };
  const available = sellableShares(ledger, pos, quote.date);
  if (!available) {
    return { ok: false, error: `遵守 A 股 T+1：${pos.stockName} 在 ${quote.date} 没有可卖股数，次一交易日方可卖出` };
  }

  const remaining = remainingPosition(ledger, pos, available, quote.date, strategy.rules);
  const amount = money(available * quote.price);
  const fee = calcSellFee(amount, enableFees);
  const cost = pos.buyPrice * pos.shares + pos.buyFee - remaining.buyPrice * remaining.shares - remaining.buyFee;
  const pnlAmount = money(amount - fee - cost);
  const pnlPct = cost > 0 ? money((pnlAmount / cost) * 100) : 0;
  const orderId = `manual:${strategy.id}:${quote.code}:${Date.now()}:${ledger.orders.length}:sell`;
  const reason = `手动模拟平仓（${quote.date} 真实腾讯价 ¥${quote.price.toFixed(2)}）`;

  const order: SoldLot = {
    id: orderId,
    strategyId: strategy.id,
    strategyVersion: strategy.version,
    stockCode: pos.stockCode,
    stockName: pos.stockName,
    date: quote.date,
    price: quote.price,
    side: 'sell',
    status: 'filled',
    shares: available,
    amount,
    fee,
    pnlAmount,
    pnlPct,
    realFollowed: pos.realFollowed,
    reason,
  };

  order.entry = missingEntry(ledger, pos);
  const nextLedger: StrategyLedger = {
    ...ledger,
    cash: money(ledger.cash + amount - fee),
    positions: ledger.positions.flatMap(p => p !== pos ? [p] : remaining.shares ? [remaining] : []),
    orders: [order, ...ledger.orders],
  };

  updateManualEquity(nextLedger, quote, existingQuotes);
  const signal: SignalItem = {
    id: `sig:${orderId}`,
    strategyId: strategy.id,
    strategyName: strategy.name,
    stockCode: pos.stockCode,
    stockName: pos.stockName,
    kind: 'sell',
    title: `${pos.stockName} 手动模拟卖出`,
    evidenceText: `${reason}，盈亏 ${pnlAmount >= 0 ? '+' : ''}¥${pnlAmount.toFixed(2)} (${pnlPct >= 0 ? '+' : ''}${pnlPct}%)`,
    triggerPrice: quote.price,
    triggerDate: quote.date,
    createdAt: quote.date,
    read: true,
    realFollowed: pos.realFollowed,
    isUrgent: false,
  };

  return { ok: true, nextLedger, order, signal };
}

