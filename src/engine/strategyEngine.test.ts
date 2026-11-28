import { afterEach,describe, expect, it, vi } from 'vitest';
afterEach(()=>vi.unstubAllGlobals());
import { A_SHARES_STOCKS, STOCK_MAP } from '../data/aSharesData';
import { buildInitialLedgers, buildInitialSignals, DEFAULT_SETTINGS, INITIAL_STRATEGIES, LEGACY_EARNINGS_TEMPLATE } from '../data/initialState';
import {
  aggregateBars,
  calcAffordableShares,
  detectConsolidationBox,
  evaluateLedger,
  executeStrategyScan,
  getStockQuote,
  runHistoricalBacktest,
  runStrategyScreening,
} from './strategyEngine';
import { isSafeApiBaseUrl, runDeepSeekTurn } from '../harness/agentEngine';
import { apply as applyHostPlugin } from '../plugin/host';
import type { SignalItem, Strategy, WorkspaceContextSnapshot } from '../types';

describe('鲸盘（WhaleDesk）金融引擎与 AI 协作回归验证', () => {
  it('1. 停牌标的（京东方A 000725）所有当日报价与回撤指标严格为 null 且无假分时图', () => {
    const suspended = STOCK_MAP['000725'];
    expect(suspended.isSuspendedToday).toBe(true);
    expect(suspended.intraday.length).toBe(0);
    const lastBar = suspended.bars[suspended.bars.length - 1];
    expect(lastBar.isSuspended).toBe(true);
    expect(lastBar.volume).toBe(0);

    const quote = getStockQuote(suspended);
    expect(quote.latestPrice).toBeNull();
    expect(quote.changePct).toBeNull();
    expect(quote.volume).toBeNull();
    expect(quote.drawdownFrom2YHighPct).toBeNull();
    expect(quote.volumeRatio).toBeNull();
  });

  it('2. 创业板标的（中际旭创 300308）一字涨停严格按 20% 幅度计算，且 60m 聚合不造假波动', () => {
    const zjxc = STOCK_MAP['300308'];
    const n = zjxc.bars.length;
    const prev = zjxc.bars[n - 2];
    const last = zjxc.bars[n - 1];
    expect(zjxc.board).toBe('创业板');
    expect(last.isLimitUp).toBe(true);
    expect(last.close).toBeCloseTo(prev.close * 1.2, 1);

    const bars60 = aggregateBars(zjxc.bars, '60m', 'qfq');
    const lastFour = bars60.slice(-4);
    expect(lastFour.every((b) => b.high === b.low && b.close === last.close && b.isLimitUp)).toBe(true);
  });

  it('3. 周期聚合支持 ISO 自然周与自然月 K 线', () => {
    const hngj = STOCK_MAP['600011'];
    const weekly = aggregateBars(hngj.bars, 'week', 'qfq');
    const monthly = aggregateBars(hngj.bars, 'month', 'qfq');
    expect(weekly.length).toBeGreaterThan(40);
    expect(monthly.length).toBeGreaterThan(10);
    expect(monthly.length).toBeLessThan(weekly.length);
  });

  it('4. 老登低位横盘策略准确排除 ST/亏损，且华能国际识别出低位 50 日窄幅箱体放量突破', () => {
    const laodeng = INITIAL_STRATEGIES.find((s) => s.id === 'strat-laodeng')!;
    const { hits } = runStrategyScreening(laodeng, A_SHARES_STOCKS);
    expect(hits.some((h) => h.stockCode === '600360')).toBe(false);
    expect(hits.some((h) => h.stockCode === '600011')).toBe(true);
    const box = detectConsolidationBox(STOCK_MAP['600011'].bars, 50);
    expect(box).not.toBeNull();
    expect(box!.isBreakoutToday).toBe(true);
    expect(box!.amplitudePct).toBeLessThanOrEqual(15);
  });

  it('5. 年报超预期选股默认跳过无一致预期标的（公牛集团），切为兜底口径后可纳入', () => {
    const earnings = LEGACY_EARNINGS_TEMPLATE;
    const strictRes = runStrategyScreening(earnings, A_SHARES_STOCKS);
    expect(strictRes.hits.some((h) => h.stockCode === '603195')).toBe(false);
    expect(strictRes.missingConsensusNames).toContain('公牛集团');

    const fallbackStrat: Strategy = {
      ...earnings,
      rules: { ...earnings.rules, missingConsensusPolicy: 'use_forecast_or_yoy', fallbackMinYoyPct: 30 },
    };
    const fallbackRes = runStrategyScreening(fallbackStrat, A_SHARES_STOCKS);
    expect(fallbackRes.hits.some((h) => h.stockCode === '603195')).toBe(true);
  });

  it('6. 组合级按日盯市回测忠实于用户参数（无暗改截断）、无未来函数且正反例严格分流', () => {
    const laodeng = INITIAL_STRATEGIES.find((s) => s.id === 'strat-laodeng')!;
    const bt50 = runHistoricalBacktest(laodeng, A_SHARES_STOCKS, { rangeKey: '1y', enableFees: true });
    expect(bt50.equityCurve.length).toBeGreaterThan(100);
    expect(bt50.bestTrades.every((t) => t.returnPct > 0)).toBe(true);
    expect(bt50.worstTrades.every((t) => t.returnPct < 0)).toBe(true);
    expect(Number((bt50.cumulativeReturnPct - bt50.benchmarkReturnPct).toFixed(2))).toBeCloseTo(
      bt50.excessReturnPct,
      1,
    );

    // 极端收紧振幅上限至 3% 时，交易数必须真实清零（证明零暗箱放宽篡改）
    const ultraStrict: Strategy = {
      ...laodeng,
      rules: { ...laodeng.rules, maxBoxAmplitudePct: 3 },
    };
    const btStrict = runHistoricalBacktest(ultraStrict, A_SHARES_STOCKS, { rangeKey: '1y', enableFees: true });
    expect(btStrict.totalTrades).toBe(0);
  });

  it('7. 初始空账本仅有现金，收益为零且无虚构净值', () => {
    const ledgers = buildInitialLedgers();
    for (const ledger of Object.values(ledgers)) {
      const stats = evaluateLedger(ledger);
      expect(ledger).toMatchObject({ initialCapital: 100000, cash: 100000, positions: [], orders: [], equityHistory: [] });
      expect(stats).toMatchObject({ totalValue: ledger.cash, marketValue: 0, returnPct: 0, totalPnl: 0 });
    }
  });

  it('8. 模拟盘扫盘严格幂等（连续点击不刷单），且买入算股数预留佣金绝不出现负现金', () => {
    expect(calcAffordableShares(1000, 10, true)).toBe(0); // 100股=1000元+5元佣金 > 1000，不可负现金
    expect(calcAffordableShares(1005, 10, true)).toBe(100);

    const laodeng = INITIAL_STRATEGIES.find((s) => s.id === 'strat-laodeng')!;
    const ledgers = buildInitialLedgers();
    const scan1 = executeStrategyScan(laodeng, ledgers[laodeng.id], A_SHARES_STOCKS, true, []);
    const scan2 = executeStrategyScan(laodeng, scan1.nextLedger, A_SHARES_STOCKS, true, scan1.newSignals);

    expect(scan1.nextLedger.orders.some(o => o.side === 'buy' && o.status === 'filled')).toBe(true);
    const filledBuys = scan1.nextLedger.orders.filter(o => o.status === 'filled' && o.side === 'buy');
    expect(scan1.nextLedger.cash).toBeCloseTo(ledgers[laodeng.id].initialCapital - filledBuys.reduce((sum, o) => sum + o.amount + o.fee, 0), 2);
    expect(scan1.nextLedger.cash).toBeGreaterThanOrEqual(0);
    expect(scan2.newSignals.length).toBe(0);
    expect(scan2.nextLedger.orders.length).toBe(scan1.nextLedger.orders.length);
  });

  it('9. 暂停状态（paused）只停新买入，必须继续守护存量持仓止损风控', () => {
    const laodeng = INITIAL_STRATEGIES.find((s) => s.id === 'strat-laodeng')!;
    const pausedStrat: Strategy = { ...laodeng, status: 'paused' };
    const ledgers = buildInitialLedgers();
    const baseLedger = ledgers[laodeng.id];
    // 把长江电力止损位人为调高到远高于现价，测试暂停态是否仍触发止损保护卖出
    const riggedLedger = {
      ...baseLedger,
      cash: 98995,
      positions: [{ id: 'fixture-pos', strategyId: laodeng.id, strategyVersion: 1, stockCode: '600900',
        stockName: '长江电力', buyDate: '2026-10-12', buyPrice: 10, shares: 100, buyFee: 5,
        peakPrice: 10, stopLossPrice: 999, realFollowed: false, buyReason: '测试建仓' }],
    };
    const res = executeStrategyScan(pausedStrat, riggedLedger, A_SHARES_STOCKS, true, []);
    expect(res.nextLedger.positions.some((p) => p.stockCode === '600900')).toBe(false);
    expect(res.newSignals.some((s) => s.stockCode === '600900' && s.kind === 'stop_loss')).toBe(true);
    // 且不会买入华能国际新开仓
    expect(res.nextLedger.positions.some((p) => p.stockCode === '600011')).toBe(false);
  });

  it('10. DeepSeek 读屏上下文移除（removedContextKeys）真实生效，绝不擅自读屏', async () => {
    const emptyCtx: WorkspaceContextSnapshot = {
      activeModule: 'market',
      stockCode: '600011',
      stockName: '华能国际',
      period: 'day',
      adjustMode: 'qfq',
      activeTab: 'financial',
      activeStrategyId: 'strat-laodeng',
      activeStrategyName: '老登低位横盘建仓',
      removedContextKeys: ['stock', 'range', 'filing', 'strategy'],
    };
    const res = await runDeepSeekTurn({
      userInput: '你好',
      context: emptyCtx,
      strategies: INITIAL_STRATEGIES,
      ledgers: buildInitialLedgers(),
      draftSession: null,
      settings: DEFAULT_SETTINGS,
    });
    expect(res.replyText).not.toContain('华能国际');
    expect(res.replyText).toContain('纯对话模式');
  });

  it('11. DeepSeek 微调年报策略止损绝不错改老登策略，且反例诊断正确定位目标策略', async () => {
    const ctx: WorkspaceContextSnapshot = {
      activeModule: 'strategy',
      stockCode: '600660',
      stockName: '福耀玻璃',
      period: 'day',
      adjustMode: 'qfq',
      activeTab: 'filings',
      activeStrategyId: 'strat-earnings',
      activeStrategyName: '年报超预期拿一个月',
      removedContextKeys: [],
    };
    const allStrategies = [...INITIAL_STRATEGIES, LEGACY_EARNINGS_TEMPLATE];
    const editRes = await runDeepSeekTurn({
      userInput: '帮我把「年报超预期拿一个月」的止损收紧到7%',
      context: ctx,
      strategies: allStrategies,
      ledgers: buildInitialLedgers(),
      draftSession: null,
      settings: DEFAULT_SETTINGS,
    });
    expect(editRes.proposal?.kind).toBe('update_strategy_rules');
    expect(editRes.proposal?.payload.strategyId).toBe('strat-earnings');
    expect((editRes.proposal?.payload.patchRules as Record<string, unknown>).stopLossPct).toBe(7);

    const diagRes = await runDeepSeekTurn({
      userInput: '诊断一下回测里「年报超预期拿一个月」万华化学这笔亏钱反例，怎么改规则能避坑？',
      context: ctx,
      strategies: allStrategies,
      ledgers: buildInitialLedgers(),
      draftSession: null,
      settings: DEFAULT_SETTINGS,
    });
    expect(diagRes.proposal).toBeUndefined();
    expect(diagRes.directActions).toContainEqual({ type: 'open_strategy', strategyId: 'strat-earnings', subTab: 'backtest' });
  });

  it('12. DeepSeek API Base URL 安全拦截非 HTTPS 外部地址', () => {
    expect(isSafeApiBaseUrl('https://api.deepseek.com')).toBe(true);
    expect(isSafeApiBaseUrl('http://127.0.0.1:8080/v1')).toBe(true);
    expect(isSafeApiBaseUrl('http://evil.example.com/v1')).toBe(false);
  });

  it('13. 通用行业词「电力/银行/中国/国际」绝不误匹配为具体个股别名', () => {
    const genericWords = ['电力', '银行', '中国', '国际'];
    for (const word of genericWords) {
      const matched = A_SHARES_STOCKS.filter((s) => s.aliases?.includes(word));
      expect(matched.length).toBe(0);
    }
    expect(STOCK_MAP['600011'].aliases).toContain('华能');
    expect(STOCK_MAP['600660'].aliases).toContain('福耀');
  });

  it('14. 默认信号为空，旧引擎兼容展示信号固件且首次成交后保持幂等', () => {
    const laodeng = INITIAL_STRATEGIES.find((s) => s.id === 'strat-laodeng')!;
    const initLedgers = buildInitialLedgers();
    const initSignals = buildInitialSignals();
    expect(initLedgers[laodeng.id].positions.some((p) => p.stockCode === '600011')).toBe(false);
    expect(initSignals).toEqual([]);

    const displayOnly: SignalItem = { id: 'fixture-display', strategyId: laodeng.id, strategyName: laodeng.name,
      stockCode: '600011', stockName: '华能国际', kind: 'buy', title: '旧版展示信号', evidenceText: '',
      triggerDate: STOCK_MAP['600011'].bars.at(-1)!.date, createdAt: '', read: false, realFollowed: false, isUrgent: false };
    const firstScan = executeStrategyScan(laodeng, initLedgers[laodeng.id], A_SHARES_STOCKS, true, [displayOnly]);
    expect(firstScan.nextLedger.positions.some((p) => p.stockCode === '600011')).toBe(true);
    expect(firstScan.nextLedger.orders.some((o) => o.stockCode === '600011' && o.side === 'buy')).toBe(true);

    const secondScan = executeStrategyScan(
      laodeng,
      firstScan.nextLedger,
      A_SHARES_STOCKS,
      true,
      [...firstScan.newSignals, displayOnly],
    );
    expect(secondScan.newSignals.length).toBe(0);
    expect(secondScan.nextLedger.orders.length).toBe(firstScan.nextLedger.orders.length);
  });

  it('15. 已归档策略拦截 AI 修改与启停提案，绝不发出无效写入卡片', async () => {
    const archivedStrategies: Strategy[] = [...INITIAL_STRATEGIES, { ...LEGACY_EARNINGS_TEMPLATE, status: 'archived' as const }];
    const ctx: WorkspaceContextSnapshot = {
      activeModule: 'strategy',
      stockCode: '600660',
      stockName: '福耀玻璃',
      period: 'day',
      adjustMode: 'qfq',
      activeTab: 'filings',
      activeStrategyId: 'strat-earnings',
      activeStrategyName: '年报超预期拿一个月',
      removedContextKeys: [],
    };
    const res = await runDeepSeekTurn({
      userInput: '帮我把「年报超预期拿一个月」的止损收紧到7%',
      context: ctx,
      strategies: archivedStrategies,
      ledgers: buildInitialLedgers(),
      draftSession: null,
      settings: DEFAULT_SETTINGS,
    });
    expect(res.proposal).toBeUndefined();
    expect(res.replyText).toContain('归档');
  });

  it('16. DeepSeek Harness Host 插件安全校验：防跨站 403、POST 单次消费命令队列、错 strategyId 显式报错', async () => {
    const registeredTools = new Map<string, { execute: (args: unknown) => Promise<unknown> }>();
    let apiHandler: ((req: any, res: any) => Promise<void>) | null = null;
    const cleanups: (() => void)[] = [];

    const mockCtx = {
      effect(fn: () => (() => void) | void) {
        const dispose = fn();
        if (typeof dispose === 'function') cleanups.push(dispose);
      },
      inject(services: string[], cb: (c: any) => void) {
        const sub = {
          effect: mockCtx.effect,
          webServer: {
            register: (cfg: { handler: (req: any, res: any) => Promise<void> }) => {
              apiHandler = cfg.handler;
              return () => {
                apiHandler = null;
              };
            },
          },
          tools: {
            register: (tool: { name: string; execute: (args: unknown) => Promise<unknown> }) => {
              registeredTools.set(tool.name, tool);
              return () => registeredTools.delete(tool.name);
            },
          },
          systemPrompt: {
            section: () => () => {},
            context: () => () => {},
          },
        };
        if (services.length > 0) cb(sub);
      },
    };

    applyHostPlugin(mockCtx);
    expect(apiHandler).not.toBeNull();
    expect(registeredTools.size).toBe(9);
    expect(registeredTools.has('whaledesk_hithink')).toBe(true);
    expect(registeredTools.has('whaledesk_valuation')).toBe(true);
    expect(registeredTools.has('whaledesk_chart_research')).toBe(true);
    expect(registeredTools.has('whaledesk_daily_briefing')).toBe(true);

    const invokeApi = async (method: string, url: string, headers: Record<string, string> = {}, payload?: unknown) => {
      let status = 200;
      let body = '';
      const res = {
        statusCode: 200,
        writeHead: (code: number) => {
          status = code;
          res.statusCode = code;
        },
        end: (chunk?: string) => {
          status = res.statusCode;
          body = chunk ?? '';
        },
      };
      const req = {
        method,
        url,
        headers,
        async *[Symbol.asyncIterator]() { if (payload) yield JSON.stringify(payload); },
      };
      await apiHandler!(req, res);
      return { status, json: body ? JSON.parse(body) : null };
    };

    // 1. 跨站请求必须 403 拒绝
    const xsite = await invokeApi('POST', '/whaledesk-api/commands/consume', { 'sec-fetch-site': 'cross-site' });
    expect(xsite.status).toBe(403);

    const contextTool = registeredTools.get('whaledesk_get_screen_context')!;
    const report = { strategies: [INITIAL_STRATEGIES[0]], ledgersSummary: { secret: true }, unreadSignalsCount: 42 };
    for (const activeModule of ['home', 'simulation']) {
      const context = { activeModule, stockCode: '600011', activeStrategyId: INITIAL_STRATEGIES[0].id,
        activeWatchlistName: '我的选股', activeWatchlistStocks: ['华能国际'],
        removedContextKeys: ['simulation_positions', 'simulation_signals'] };
      expect((await invokeApi('POST', '/whaledesk-api/context', {}, { ...report, context })).status).toBe(200);
      const result = await contextTool.execute({}) as Record<string, unknown>;
      expect(result).toMatchObject({ connected: true, stock: null, strategies: [], activeStrategy: null });
      expect(result.ledgersSummary).toBeUndefined();
      expect(result.unreadSignalsCount).toBeUndefined();
      if (activeModule === 'home') expect(result.home).toMatchObject({ watchlist: { name: '我的选股', stocks: ['华能国际'] } });
    }

    // 2. 传入无效 strategyId 必须报错不张冠李戴
    const screenTool = registeredTools.get('whaledesk_screen_and_backtest')!;
    const badStrat = (await screenTool.execute({ strategyId: 'not-exist-id' })) as { ok: boolean; error?: string };
    expect(badStrat.ok).toBe(false);
    expect(badStrat.error).toContain('未找到');

    const row = Object.assign(Array(40).fill(''), { 1: '京东方A', 2: '000725', 6: '0', 30: '20261120150000' });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: { sz000725: {
      qt: { sz000725: row }, qfqday: [['2026-11-20', 4, 4, 4, 4, 0]],
    } } })));
    // 3. 停牌股拒绝画箱体
    const viewTool = registeredTools.get('whaledesk_control_view')!;
    const suspBox = (await viewTool.execute({ action: 'draw_box', stockQuery: '000725' })) as { ok: boolean; error?: string };
    expect(suspBox.ok).toBe(false);
    expect(suspBox.error).toContain('停牌');

    // 4. POST /commands/consume 消费后队列清空（无重复消费）
    await viewTool.execute({ action: 'open_stock', stockQuery: '600011', period: 'week', overlays: ['MA', 'BOLL'] });
    const firstBatch = await invokeApi('POST', '/whaledesk-api/commands/consume', { 'sec-fetch-site': 'same-origin' });
    expect(firstBatch.status).toBe(200);
    expect(firstBatch.json.commands.length).toBeGreaterThan(0);

    const secondBatch = await invokeApi('POST', '/whaledesk-api/commands/consume', { 'sec-fetch-site': 'same-origin' });
    expect(secondBatch.status).toBe(200);
    expect(secondBatch.json.commands.length).toBe(0);

    // 清理插件全局态
    for (const fn of cleanups) fn();
  });
});

describe('策略扫描卡片与规则边界', () => {
  it('17. 默认低位箱体策略的每张命中卡片都带有股票标识和有效箱体', () => {
    const strategy = INITIAL_STRATEGIES.find((s) => s.id === 'strat-laodeng')!;
    const { hits } = runStrategyScreening(strategy, A_SHARES_STOCKS);
    expect(hits.length).toBeGreaterThan(0);

    for (const hit of hits) {
      expect(hit.stockCode).toMatch(/^\d{6}$/);
      expect(hit.stockName).toMatch(/\S/);
      expect(STOCK_MAP[hit.stockCode]?.name).toBe(hit.stockName);
      expect([hit.boxUpper, hit.boxLower, hit.boxDays].every(Number.isFinite)).toBe(true);
      expect(hit.boxLower).toBeGreaterThan(0);
      expect(hit.boxUpper).toBeGreaterThan(hit.boxLower!);
      expect(hit.boxDays).toBeGreaterThan(0);
    }
  });

  it('18. 策略规则裁剪越界值和非有限数，保留合法的本金下限', async () => {
    const { clampStrategyRules } = await import('../store/useWorkbenchStore');
    const strategy = INITIAL_STRATEGIES.find((s) => s.id === 'strat-laodeng')!;
    const rules = clampStrategyRules({
      ...strategy.rules,
      minDrawdownFrom2YHighPct: 0,
      maxBoxAmplitudePct: 100,
      initialCapital: 10000,
      stopLossPct: Number.NaN,
      maxPositions: Number.POSITIVE_INFINITY,
      boxLookbackDays: Number.NEGATIVE_INFINITY,
    });

    expect(rules).toMatchObject({
      maxBoxAmplitudePct: 60,
      initialCapital: 10000,
      stopLossPct: 5,
      maxPositions: 20,
      boxLookbackDays: 5,
    });
    expect(rules.minDrawdownFrom2YHighPct).toBeGreaterThanOrEqual(0);
    expect(rules.minDrawdownFrom2YHighPct).toBeLessThanOrEqual(90);
    for (const value of Object.values(rules)) {
      if (typeof value === 'number') expect(Number.isFinite(value)).toBe(true);
    }
  });
});
