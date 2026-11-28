import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildInitialAnnotations, buildInitialLedgers, buildInitialNotes, buildInitialSignals, INITIAL_STRATEGIES, LEGACY_EARNINGS_TEMPLATE } from '../data/initialState';
import type { FinancialSnapshot, KlineBar, SimPosition, StockInfo, Strategy, StrategyLedger } from '../types';
import type { Frame } from '../data/quoteFeed';
import { evaluateLedger } from './strategyEngine';
import { executeManualSimBuy, executeManualSimSell, executeRealStrategyScan, manualQuote, markRealLedgers, rebuildRealEquityHistory, sanitizeLegacyDemoState,
  scanRealLedgers, shouldAutoScanStrategy, type RealQuoteMark } from './realSimulation';

const strategy = INITIAL_STRATEGIES[0];
const empty = () => buildInitialLedgers()[strategy.id];
const code = '600900';
const day = '2026-11-20';
const bar = (date: string, close: number, volume = 100): KlineBar => ({
  date, open: close, high: close, low: close, close, volume, amount: close * volume, adjFactor: 1,
});
function stock(symbol = code, lastPrice = 10.5): StockInfo {
  const bars = Array.from({ length: 70 }, (_, i) => {
    const date = new Date(Date.parse(day) - (69 - i) * 86400000).toISOString().slice(0, 10);
    return { ...bar(date, i === 69 ? lastPrice : 10, i === 69 ? 200 : 100),
      high: i === 0 ? 20 : i === 69 ? lastPrice : 10.1, low: i === 69 ? lastPrice : 9.9 };
  });
  return { code: symbol, name: symbol, bars, board: '主板', industry: '电力', concepts: [], exchange: 'SH', pinyin: '',
    isSuspendedToday: false, isST: false, isLossMaking: false, peTtm: null, pb: null, turnoverRate: null,
    dividendYield: null, revenueGrowth: null, profitGrowth: null, consensusProfitGrowth: null, marketCapBillion: 1,
    twoYearHigh: 20, intraday: [], filings: [] };
}
const financial = (symbol: string): FinancialSnapshot => ({ code: symbol, name: symbol, source: 'eastmoney',
  reportDate: '2026-09-30', reportLabel: 'Q3', noticeDate: '2026-10-28', parentNetProfit: 100, profitYoyPct: 8, revenueYoyPct: 3, roePct: 5,
  dividendYieldPct: 2 });
function scan(ledger = empty(), s = strategy, stocks = [stock()], extra: Partial<Parameters<typeof executeRealStrategyScan>[0]> = {}) {
  return executeRealStrategyScan({ strategy: s, ledger, stocks, financials: Object.fromEntries(stocks.map(v => [v.code, financial(v.code)])),
    enableFees: true, existingSignals: [], ...extra });
}
const pos: SimPosition = { id: 'mine', strategyId: strategy.id, strategyVersion: 1, stockCode: code, stockName: code,
  buyDate: '2026-11-18', buyPrice: 10, buyFee: 5, shares: 100, peakPrice: 10, stopLossPrice: 9,
  buyReason: '原始建仓', realFollowed: true };
const holding = (patch: Partial<SimPosition> = {}): StrategyLedger => ({ ...empty(), cash: 98995, positions: [{ ...pos, ...patch }] });
const mark: RealQuoteMark = { code, name: code, date: day, price: 10.5, changePct: 5, source: 'tencent' };
afterEach(() => vi.unstubAllGlobals());

describe('真实模拟盘', () => {
  it('空账本、信号、个人笔记、默认标注与曲线为空', () => {
    expect(empty()).toMatchObject({ initialCapital: 100000, cash: 100000, orders: [], positions: [], equityHistory: [] });
    expect(buildInitialSignals()).toEqual([]);
    expect(buildInitialNotes()).toEqual([]);
    expect(buildInitialAnnotations()).toEqual({});
    expect(INITIAL_STRATEGIES.every(s => s.lastScanAt === undefined)).toBe(true);
    expect(rebuildRealEquityHistory({ ledger: empty(), stockBarsByCode: {}, hs300Bars: [bar(day, 3000)] })).toEqual([]);
  });

  it('逐仓使用同一个腾讯来源，缺价仅暴露已定价小计', () => {
    const l = holding();
    const valued = evaluateLedger(l, { [code]: mark });
    expect(valued).toMatchObject({ marketValue: 1050, pricedMarketValue: 1050, totalValue: 100045, totalPnl: 45, hasIncompleteQuotes: false });
    for (const marks of [{}, { [code]: { ...mark, price: NaN } }, { [code]: { ...mark, source: 'demo' } }]) {
      const v = evaluateLedger(l, marks as Record<string, RealQuoteMark>);
      expect(v).toMatchObject({ missingQuoteCodes: [code], hasIncompleteQuotes: true, pricedMarketValue: 0 });
      expect(Number.isFinite(v.totalValue)).toBe(false);
    }
    expect(evaluateLedger(l, undefined, { strictReal: true }).missingQuoteCodes).toEqual([code]);
  });

  it('迁移彻底重置旧离线模拟账本（含历史离线扫盘残留与扣歪现金）和旧信号，保留用户策略、自选、笔记和外观，二次加载幂等', () => {
    const mine = scan().nextLedger;
    const legacyScanOrder = { ...mine.orders[0], id: 'ord-scan-600886', stockCode: '600886', stockName: '国投电力' };
    const legacyScanPos = { ...pos, id: 'pos-scan-600886', stockCode: '600886', stockName: '国投电力' };
    const notes = ['note-init-1', 'note-init-2', 'mine'].map(id => ({ id, stockCode: code, content: id, createdAt: day }));
    const signals = ['sig-init-1', 'sig-scan-600886'].map(id => ({ ...scan().newSignals[0], id }));
    const ann = { id: 'ann-box-600900-50', stockCode: code, kind: 'box' as const, source: 'ai' as const,
      endDate: '2026-11-19', createdAt: day, label: '', color: '' };
    const old = { demoSeedPurgedV1: true, settings: { theme: 'light' }, watchlists: [{ id: 'my-list' }], notes, signals,
      strategies: [{ ...strategy, lastScanAt: day + ' 14:30' }, { ...strategy, id: 'my-strategy', name: '我的自建策略', lastScanAt: day + ' 11:05' }],
      annotationsByStock: { [code]: [ann, { ...ann, id: 'ann-range-mine' }, { ...ann, source: 'user' as const }] },
      ledgers: {
        seed: { ...mine, cash: 44371, positions: [legacyScanPos], orders: [legacyScanOrder] },
      } };
    const clean = sanitizeLegacyDemoState(old);
    expect(clean.demoSeedPurgedV2).toBe(true);
    expect(clean.ledgers.seed).toMatchObject({ cash: 100000, orders: [], positions: [], equityHistory: [] });
    expect(clean.notes.map(x => x.id)).toEqual(['mine']);
    expect(clean.signals).toEqual([]);
    expect(clean.annotationsByStock[code]).toEqual(old.annotationsByStock[code].slice(1));
    expect(clean.strategies[0].lastScanAt).toBeUndefined();
    expect(clean.strategies[1]).toMatchObject({ id: 'my-strategy', name: '我的自建策略', lastScanAt: undefined });
    expect(clean.watchlists).toBe(old.watchlists);
    expect(clean.settings).toBe(old.settings);
    expect(sanitizeLegacyDemoState(clean)).toBe(clean);
  });

  it('箱体突破按真实收盘、手数和佣金入账，财报缺失不买，当日订单和信号去重', () => {
    expect(scan(empty(), strategy, [stock()], { financials: {} }).nextLedger.orders).toEqual([]);
    const first = scan();
    expect(first.nextLedger.orders[0]).toMatchObject({ date: day, price: 10.5, shares: 1900, amount: 19950, fee: 5, status: 'filled' });
    expect(first.nextLedger.cash).toBe(80045);
    expect(first.newSignals[0]).toMatchObject({ kind: 'buy', triggerDate: day, realFollowed: false, read: false, isUrgent: false });
    expect(first.nextLedger.equityHistory.at(-1)?.totalValue).toBe(evaluateLedger(first.nextLedger, { [code]: mark }).totalValue);
    expect(scan(first.nextLedger).nextLedger.orders).toEqual(first.nextLedger.orders);
    expect(scan(empty(), strategy, [stock()], { existingSignals: first.newSignals }).nextLedger.orders).toEqual([]);
    expect(scan(empty(), strategy, [stock()], { candidateCodes: [] }).nextLedger.orders).toEqual([]);
  });

  it('主板及创业板一字涨停、资金或仓位不足均不扣款，跳过单可重试', () => {
    const cases: [StockInfo, Strategy, StrategyLedger, string][] = [
      [stock(code, 11), strategy, empty(), 'skipped_limit_up'],
      [{ ...stock('300001', 12), board: '创业板' }, strategy, empty(), 'skipped_limit_up'],
      [stock(), { ...strategy, rules: { ...strategy.rules, maxPositions: 0 } }, empty(), 'skipped_no_cash'],
      [stock(), strategy, { ...empty(), cash: 100 }, 'skipped_no_cash'],
    ];
    for (const [s, strat, l, status] of cases) {
      const first = scan(l, strat, [s]);
      expect(first.nextLedger.orders[0]).toMatchObject({ status, amount: 0, shares: 0, fee: 0 });
      expect(first.nextLedger.cash).toBe(l.cash);
      expect(scan(first.nextLedger, strat, [s]).nextLedger.orders).toEqual(first.nextLedger.orders);
    }
  });

  it('暂停仍按止损、箱底和移动止盈卖出，扣佣金与印花税，保留实盘提醒与原买入依据', () => {
    for (const patch of [{ stopLossPrice: 11 }, { boxLower: 11 }, { peakPrice: 14 }]) {
      const first = scan(holding(patch), { ...strategy, status: 'paused' });
      expect(first.nextLedger.orders[0]).toMatchObject({ side: 'sell', date: day, status: 'filled', shares: 100, fee: 5.53, pnlAmount: 39.47 });
      expect(first.newSignals[0]).toMatchObject({ isUrgent: true, triggerDate: day });
      expect(first.nextLedger.positions).toEqual([]);
      expect(first.nextLedger.cash).toBe(100039.47);
      expect(first.nextLedger.equityHistory.at(-1)?.totalValue).toBe(first.nextLedger.cash);
    }
  });

  it('T+1、停牌、无日K、一字跌停时保留持仓与现金', () => {
    const l = holding({ stopLossPrice: 12 });
    for (const s of [{ ...stock(), isSuspendedToday: true }, { ...stock(), bars: [bar(day, 10, 0)] },
      { ...stock(), bars: [bar(day, NaN)] }]) {
      const result = scan(l, strategy, [s]);
      expect(result.unavailableCodes).toContain(code);
      expect(result.nextLedger).toEqual(l);
    }
    expect(scan(holding({ buyDate: day, stopLossPrice: 12 })).nextLedger.orders).toEqual([]);
    const down = scan(l, strategy, [stock(code, 9)]);
    expect(down.nextLedger.orders[0].status).toBe('pending_limit_down');
    expect(down.nextLedger.cash).toBe(l.cash);
    expect(scan(down.nextLedger, strategy, [stock(code, 9)]).nextLedger.orders).toEqual(down.nextLedger.orders);
  });

  it('年报策略不买入，按真实交易日计算到期，未到期不重复扣天数', () => {
    const earnings = { ...LEGACY_EARNINGS_TEMPLATE, rules: { ...LEGACY_EARNINGS_TEMPLATE.rules, holdingTradingDays: 2 } };
    expect(scan(empty(), earnings).skippedReason).toContain('机构一致预期');
    expect(scan(empty(), earnings).nextLedger.orders).toEqual([]);
    const held = scan(holding({ buyDate: '2026-11-19' }), earnings);
    expect(held.nextLedger.positions[0].targetSellDaysLeft).toBe(1);
    expect(scan(held.nextLedger, earnings).nextLedger.positions[0].targetSellDaysLeft).toBe(1);
    expect(scan(holding(), earnings).newSignals[0].kind).toBe('countdown_due');
  });

  it('逐日重放买卖，停牌沿用最近有效收盘，指数按真实点位，回撤由净值计算', () => {
    const l = { ...empty(), initialCapital: 2000, cash: 1889.55 };
    const buy = { ...scan().nextLedger.orders[0], date: '2026-11-16', price: 10, shares: 100, amount: 1000, fee: 5 };
    const sell = { ...buy, side: 'sell' as const, date: day, price: 9, amount: 900, fee: 5.45 };
    const dates = [buy.date, '2026-11-17', '2026-11-18', '2026-11-19', day];
    const hs300Bars = dates.map((d, i) => bar(d, 3000 + 30 * i));
    const bars = [bar(dates[0], 10), bar(dates[1], 12), bar(dates[2], 8, 0), bar(day, 9)];
    const ledger = { ...l, orders: [sell, buy] };
    const history = rebuildRealEquityHistory({ ledger, stockBarsByCode: { [code]: bars }, hs300Bars });
    expect(history.map(h => h.totalValue)).toEqual([1995, 2195, 2195, 2195, 1889.55]);
    expect(history.map(h => h.hs300Pct)).toEqual([0, 1, 2, 3, 4]);
    expect(history.at(-1)?.returnPct).toBe(-5.52);
    expect(rebuildRealEquityHistory({ ledger: { ...ledger, cash: ledger.cash + 1 }, stockBarsByCode: { [code]: bars }, hs300Bars })).toEqual([]);
    expect(evaluateLedger({ ...ledger, equityHistory: history }, {}).maxDrawdownPct).toBe(13.92);
  });

  it('指数断连时保留已确认的曲线末日和同日基准回报', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Error('offline')));
    const latest = { date: '2026-11-23', totalValue: 100045, returnPct: 0.05, hs300Pct: 0.7 };
    const l = { ...holding(), equityHistory: [latest] };
    const reader = async (): Promise<Frame> => ({ source: 'tencent', stock: stock(), date: day, amount: null });
    const stale = await markRealLedgers({ [strategy.id]: l }, reader);
    expect(stale.equityHistories[strategy.id]).toBeUndefined();
    const sameDay = { ...l, equityHistory: [{ ...latest, date: day }] };
    const current = await markRealLedgers({ [strategy.id]: sameDay }, reader);
    expect(current.equityHistories[strategy.id]?.at(-1)).toMatchObject({ date: day, hs300Pct: 0.7 });
  });

  it('离线、demo、过期缓存均不能记账或盯市，缺行情不覆盖已核验曲线', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Error('offline')));
    const l = holding();
    const request = { strategies: [{ ...strategy, rules: { ...strategy.rules, poolPreset: 'custom' as const, customPoolCodes: [code] } }],
      ledgers: { [strategy.id]: l }, existingSignals: [], watchlists: [], enableFees: true };
    for (const patch of [{ source: 'demo' as const }, { source: 'tencent' as const, cached: true }]) {
      const reader = async (): Promise<Frame> => ({ stock: stock(), date: day, amount: null, ...patch });
      expect(await scanRealLedgers(request, reader)).toMatchObject({ ok: false, error: expect.stringContaining('未记账') });
      expect(await markRealLedgers(request.ledgers, reader)).toMatchObject({ quotes: {}, equityHistories: {} });
    }
  });
});

describe('模拟盘 Host 路由', () => {
  it('从未复权腾讯与东方财富响应扫盘，逐策略隔离候选池，盯市复算相同终值', async ({onTestFinished}) => {
    const dir=await mkdtemp(join(tmpdir(),'wd-scan-'));
    vi.stubEnv('WHALEDESK_DAILY_CACHE_DIR',dir);
    onTestFinished(async()=>{vi.unstubAllEnvs();await rm(dir,{recursive:true,force:true});});
    const { apply } = await import('../plugin/host');
    type Request = AsyncIterable<string> & { method: string; url: string; headers: Record<string, string> };
    type Handler = (req: Request, res: { writeHead(status: number): void; end(data: string): void }) => Promise<void>;
    let handler!: Handler;
    apply({
      effect() {},
      inject(services: string[], setup: (ctx: unknown) => void) {
        if (services.includes('webServer')) setup({
          effect: (register: () => void) => register(),
          webServer: { register: (route: { handler: Handler }) => { handler = route.handler; } },
        });
      },
    });
    async function post<T>(action: string, value: unknown) {
      let payload!: T;
      await handler({ method: 'POST', url: '/whaledesk-api/simulation/' + action, headers: { 'sec-fetch-site': 'same-origin' },
        async *[Symbol.asyncIterator]() { yield JSON.stringify(value); } }, {
        writeHead(status) { expect(status).toBe(200); }, end(data) { payload = JSON.parse(data); },
      });
      return payload;
    }
    const pool = ['601998', '601997'];
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const u = new URL(input);
      requests.push(u.href);
      if (u.hostname === 'datacenter-web.eastmoney.com') {
        return Response.json({ success: true, result: { pages: 1, data: pool.map(c => ({
          SECURITY_CODE: c, REPORTDATE: '2026-09-30', NOTICE_DATE: '2026-11-01', PARENT_NETPROFIT: 100,
        })) } });
      }
      const params = u.searchParams.get('param')!.split(',');
      const id = params[0];
      if (params[1] !== 'day' || params.at(-1) !== '') throw Error('应仅请求未复权日K');
      const bars = id === 'sh000300' ? [bar('2026-11-19', 3100), bar(day, 3200)] : stock(id.slice(2)).bars;
      return Response.json({ data: { [id]: { qt: { [id]: ['', id, id.slice(2)] },
        day: bars.map(b => [b.date, b.open, b.close, b.high, b.low, b.volume]) } } });
    }));
    const strategies = pool.map((c, i): Strategy => ({ ...strategy, id: 'pool-' + i,
      rules: { ...strategy.rules, poolPreset: i ? 'watchlist' : 'custom', customPoolCodes: [c], minDividendYieldPct: undefined } }));
    const ledgers = Object.fromEntries(strategies.map(s => [s.id, { ...empty(), strategyId: s.id }]));
    const request = { strategies, ledgers, existingSignals: [], watchlists: [{ kind: 'manual', stockCodes: [pool[1]] }], enableFees: true };
    const scan = await post<Awaited<ReturnType<typeof scanRealLedgers>>>('scan', request);
    expect(scan.ok).toBe(true);
    if (!scan.ok) throw Error(scan.error);
    for (const [i, s] of strategies.entries()) {
      expect(scan.ledgers[s.id].positions.map(p => p.stockCode)).toEqual([pool[i]]);
    }
    expect(scan.newSignals.length).toBe(2);
    expect(scan.dataDate).toBe(day);
    expect(requests.some(url => url.includes('sh000300,day,,,120,'))).toBe(true);
    expect(requests.some(url => url.includes('datacenter-web.eastmoney.com'))).toBe(true);
    requests.length=0;
    const cachedScan=await post<Awaited<ReturnType<typeof scanRealLedgers>>>('scan',request);
    expect(cachedScan.ok).toBe(true);
    expect(requests.some(u=>pool.some(c=>u.includes('sh'+c+',day')))).toBe(false);
    const marks = await post<Awaited<ReturnType<typeof markRealLedgers>>>('mark', { ledgers: scan.ledgers });
    expect(marks.quotes).toEqual(scan.quotes);
    for (const s of strategies) {
      const ledger = scan.ledgers[s.id];
      expect(marks.equityHistories[s.id]).toEqual(ledger.equityHistory);
      expect(marks.equityHistories[s.id].at(-1)?.totalValue).toBe(evaluateLedger(ledger, marks.quotes).totalValue);
    }
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Error('offline after a successful scan')));
    const offline = await post<Awaited<ReturnType<typeof scanRealLedgers>>>('scan', { ...request, ledgers: scan.ledgers });
    expect(offline).toMatchObject({ ok: false, error: expect.stringContaining('未记账') });
  });

  it('自动扫盘判断遵守首次必扫、盘中15分钟、收盘15:05与周末静默规则', () => {
    const running = { ...strategy, status: 'running' as const, lastScanAt: undefined };
    expect(shouldAutoScanStrategy(running, new Date('2026-11-28T03:00:00Z'))).toBe(false); // 周末不启动首次自动扫描

    const sat = new Date('2026-11-28T03:00:00Z'); // 周六 CST 11:00
    expect(shouldAutoScanStrategy({ ...running, lastScanAt: '2026-11-27T07:10:00Z' }, sat)).toBe(false);

    const friIntraday = new Date('2026-11-27T02:30:00Z'); // 周五 CST 10:30
    expect(shouldAutoScanStrategy({ ...running, lastScanAt: '2026-11-27T02:20:00Z' }, friIntraday)).toBe(false);
    expect(shouldAutoScanStrategy({ ...running, lastScanAt: '2026-11-27T02:14:00Z' }, friIntraday)).toBe(true);

    const friClose = new Date('2026-11-27T07:10:00Z'); // 周五 CST 15:10
    expect(shouldAutoScanStrategy({ ...running, lastScanAt: '2026-11-27T06:50:00Z' }, friClose)).toBe(true);
    expect(shouldAutoScanStrategy({ ...running, lastScanAt: '2026-11-27T07:06:00Z' }, friClose)).toBe(false);
  });

  it('手动模拟建仓与平仓按真实价记账、计算止损并遵守 T+1', () => {
    const buyQuote = { code: '600011', name: '华能国际', price: 8.0, date: '2026-11-26', changePct: 1.2, source: 'tencent' as const };
    const buyRes = executeManualSimBuy({
      strategy,
      ledger: empty(),
      quote: buyQuote,
      requestedShares: 1000,
      enableFees: true,
    });
    expect(buyRes.ok).toBe(true);
    if (!buyRes.ok) throw Error(buyRes.error);
    expect(buyRes.nextLedger.positions).toHaveLength(1);
    expect(buyRes.nextLedger.positions[0].shares).toBe(1000);
    expect(buyRes.nextLedger.cash).toBeLessThan(100000 - 8000);

    // 当日卖出被 T+1 拦截
    const sameDaySell = executeManualSimSell({
      strategy,
      ledger: buyRes.nextLedger,
      stockCode: '600011',
      quote: buyQuote,
      enableFees: true,
    });
    expect(sameDaySell.ok).toBe(false);

    // 次日按 8.50 卖出正常结算盈亏
    const nextDaySell = executeManualSimSell({
      strategy,
      ledger: buyRes.nextLedger,
      stockCode: '600011',
      quote: { ...buyQuote, date: '2026-11-27', price: 8.5 },
      enableFees: true,
    });
    expect(nextDaySell.ok).toBe(true);
    if (!nextDaySell.ok) throw Error(nextDaySell.error);
    expect(nextDaySell.nextLedger.positions).toHaveLength(0);
    expect(nextDaySell.order.pnlAmount).toBeGreaterThan(450);
  });
});



it.each([0, -100, 1, 150, 200.5, NaN, Infinity])('rejects explicit invalid lot size %s', requestedShares => {
  expect(executeManualSimBuy({ strategy, ledger: empty(), quote: mark, requestedShares, enableFees: true }).ok).toBe(false);
});

it('rejects stale, mismatched, adjusted and suspended quotes even with valid earlier bars', () => {
  const frame: Frame = { source: 'tencent', stock: stock(), date: day, amount: null };
  expect(manualQuote(frame, code)).toMatchObject({ code, date: day });
  expect(() => manualQuote(frame, '600011')).toThrow();
  for (const bad of [
    { ...frame, source: 'demo' as const }, { ...frame, cached: true }, { ...frame, date: '2026-11-19' },
    { ...frame, stock: { ...stock(), isSuspendedToday: true } },
    { ...frame, stock: { ...stock(), bars: [...stock().bars.slice(0,-1), bar(day, 10, 0)] } },
    { ...frame, daily: { adjustment: 'qfq' } } as Frame,
  ]) expect(() => manualQuote(bad, code)).toThrow();
});

it('settles only unlocked shares after adding to a carried lot, including automatic stops and equity replay', () => {
  const added = executeManualSimBuy({ strategy, ledger: holding(), quote: mark, requestedShares: 200, enableFees: true });
  if (!added.ok) throw Error(added.error);
  expect(added.nextLedger.equityHistory.at(-1)?.totalValue).toBe(added.nextLedger.cash + 300 * mark.price);
  const sold = executeManualSimSell({ strategy, ledger: added.nextLedger, stockCode: code, quote: mark, enableFees: true });
  if (!sold.ok) throw Error(sold.error);
  expect(sold.order.shares).toBe(100);
  expect(sold.nextLedger.positions[0]).toMatchObject({ shares: 200, buyDate: day, buyPrice: mark.price });
  const nextStock = stock();
  nextStock.bars.push(bar('2026-11-23', mark.price));
  const guarded = scan(sold.nextLedger, { ...strategy, status: 'paused', rules: { ...strategy.rules, holdingTradingDays: 2 } }, [nextStock]);
  expect(guarded.nextLedger.positions[0]).toMatchObject({ shares: 200, targetSellDaysLeft: 1 });
  expect(executeManualSimSell({ strategy, ledger: sold.nextLedger, stockCode: code, quote: mark, enableFees: true }).ok).toBe(false);
  const history = rebuildRealEquityHistory({ ledger: sold.nextLedger, stockBarsByCode: { [code]: stock().bars }, hs300Bars: [] });
  expect(history.at(-1)).toEqual(sold.nextLedger.equityHistory.at(-1));
  const stopped = scan({ ...added.nextLedger, positions: added.nextLedger.positions.map(p => ({ ...p, stopLossPrice: 99 })) });
  expect(stopped.nextLedger.orders[0]).toMatchObject({ side: 'sell', shares: 100 });
  expect(stopped.nextLedger.positions[0].shares).toBe(200);
});

it('runs the closing scan at exactly 15:05 even after 14:59, skips lunch and watches paused positions', () => {
  const lastScanAt = '2026-11-27T06:59:00Z';
  const close = new Date('2026-11-27T07:05:00Z');
  expect(shouldAutoScanStrategy({ ...strategy, lastScanAt }, close)).toBe(true);
  expect(shouldAutoScanStrategy({ ...strategy, lastScanAt: close.toISOString() }, close)).toBe(false);
  expect(shouldAutoScanStrategy({ ...strategy, lastScanAt: day }, new Date('2026-11-27T03:31:00Z'))).toBe(false);
  expect(shouldAutoScanStrategy({ ...strategy, status: 'paused', lastScanAt }, close, true)).toBe(true);
  expect(shouldAutoScanStrategy({ ...strategy, status: 'paused', lastScanAt }, close, false)).toBe(false);
});


it('rejects prices older than a verified equity point or an opening lot with no buy order', () => {
  for (const ledger of [{ ...empty(), equityHistory: [{ date: '2026-11-23', totalValue: 100000, returnPct: 0, hs300Pct: null }] },
    holding({ buyDate: '2026-11-23' })]) {
    expect(executeManualSimBuy({ strategy, ledger, quote: mark, requestedShares: 100, enableFees: true })).toMatchObject({ ok: false });
  }
});

it('blocks an unfillable one-price limit on the matching manual side', () => {
  for (const [price,side] of [[11,'buy'],[9,'sell']] as const) {
    const target = stock();
    target.bars = [bar('2026-11-19', 10), bar(day,price)];
    const frame: Frame = { source:'tencent', stock:target, date:day, amount:null };
    expect(() => manualQuote(frame,code,side)).toThrow('一字');
    expect(manualQuote(frame,code,side === 'buy' ? 'sell' : 'buy').price).toBe(price);
  }
});
it('手动成交拒绝伪装为实时帧的落盘日线，也拒绝快照与末根日线日期不一致',()=>{
  const frame:Frame={stock:stock(),source:'tencent',date:day,amount:null};
  expect(()=>manualQuote({...frame,stock:{...frame.stock,dailyProvider:'parquet'}},code)).toThrow('未复权');
  expect(()=>manualQuote({...frame,quoteDateConfirmed:false},code)).toThrow('未复权');
});
