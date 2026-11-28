import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INITIAL_STRATEGIES } from '../data/initialState';
import type { readPoolFundamentals } from '../data/fundamentals';
import type { Frame } from '../data/quoteFeed';
import type { FinancialSnapshot, KlineBar } from '../types';
import { screenRealBoxStocks } from '../engine/realBoxScreener';
import { collectBriefingSnapshot, readBriefingSnapshot, readLatestBriefingState, saveBriefingResult } from './dailyBriefing';
import { apply } from './host';

const strategy = INITIAL_STRATEGIES.find(s => s.kind === 'box_breakout')!;
const code = '600001';
const days = (i: number) => new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10);
function frame(code: string, close = 10.5): Frame {
  const bars: KlineBar[] = Array.from({ length: 70 }, (_, i) => ({
    date: days(i), open: 10, close: i === 69 ? close : 10, low: 9.9,
    high: i === 0 ? 20 : i === 69 ? Math.max(10.1, close) : 10.1,
    volume: i === 69 ? 200 : 100, amount: 1000, adjFactor: 1,
  }));
  return { source: 'tencent', amount: null, date: days(69), stock: {
    code, name: '证券' + code, bars, intraday: [], filings: [], pinyin: '', exchange: 'SH',
    board: '主板', industry: '', concepts: [], isST: false, isLossMaking: false, isSuspendedToday: false,
    peTtm: null, pb: null, dividendYield: null, revenueGrowth: null, profitGrowth: null,
    consensusProfitGrowth: null, twoYearHigh: 20, marketCapBillion: 1, turnoverRate: null,
  } };
}
const pdf = (id: number) => 'https://static.cninfo.com.cn/finalpage/2026-03-10/' + id + '.PDF';
const financial = (code: string): FinancialSnapshot => ({
  code, name: '证券' + code, source: 'eastmoney', reportDate: '2025-12-31', reportLabel: '2025年报',
  noticeDate: '2026-03-01', parentNetProfit: 10000, profitYoyPct: 11, roePct: 9, revenueYoyPct: 15,
});
function dependencies() {
  return {
    readFrame: vi.fn(async (c: string) => frame(c, c === code ? 10.5 : 10)),
    readFinancialSnapshots: vi.fn(async (codes: string[]) => Object.fromEntries(codes.map(c => [c, financial(c)]))),
    readPoolFundamentals: vi.fn<typeof readPoolFundamentals>(async codes =>
      Object.fromEntries(codes.map(c => [c, {
        code: c, report: financial(c), dividendYieldPct: 2, consensusGrowthPct: 5,
        ratingOrgNum: null, ratingBuyNum: null, ratingAddNum: null, targetPriceMin: null,
        targetPriceMax: null, epsActualYear: null, epsForecastYear: null, epsForecast: null,
        industry: null, concepts: [],
      }]))),
    readCompanyAnnouncements: vi.fn(async (c: string) => ({
      code: c, source: '巨潮资讯', kind: 'recent' as const, through: days(69),
      items: [1, 2, 3, 4].map(i => ({ id: String(i), code: c, title: '披露文件' + i,
        published: days((c === code ? 69 : 31) - i), url: pdf(i) })),
    })),
  };
}
const position = { strategyId: strategy.id, strategyName: strategy.name, stockCode: code,
  stockName: '证券' + code, avgCost: 11, holdDays: 8, maxHoldDays: 10, stopLossPct: 5, realFollowed: true };
const item = { category: '业绩公告', urgent: false, evidenceType: 'announcement',
  title: '  公司披露年度报告  ', reason: '  可核对该公司在巨潮发布的最新公告原文。  ', priority: 3, stockCode: code, filingUrl: pdf(1) };

describe('Host 每日精选', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'whaledesk-briefing-test-'));
    vi.stubEnv('WHALEDESK_BRIEFING_DIR', dir);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('按真实日K和财报筛选，保留公告原文、持仓独有行情与可复核的计量', async () => {
    const deps = dependencies();
    const second = '600002';
    const snapshot = await collectBriefingSnapshot({ watchlistCodes: [code, second, 'bad', ' ' + code],
      strategies: [strategy, { ...strategy, status: 'paused' }, { ...strategy, kind: 'earnings_surprise' }],
      positions: [position, { ...position, stockCode: '600003', buyDate: days(55) }] }, deps);
    expect(deps.readFrame.mock.calls).toEqual([code, second, '600003'].map(c => [c, 'none', 'day']));
    expect(deps.readCompanyAnnouncements.mock.calls).toEqual([[code, 'recent'], [second, 'recent']]);
    expect(snapshot).toMatchObject({ dataDate: days(69), sources: {
      quotesOk: 3, quotesFailed: [], announcementsOk: 2, announcementsFailed: [], financialsLoaded: true,
    } });
    expect(snapshot.watchlistQuotes.map(q => q.code)).toEqual([code, second]);
    expect(snapshot.watchlistQuotes[0]).toMatchObject({ close: 10.5, changePct: 5, volumeRatio5d: 2,
      drawdownFrom2YHighPct: 47.5, isSuspended: false });
    const stocks = [frame(code), frame(second, 10), frame('600003', 10)].map(f => ({
      ...f.stock, verifiedFundamentals: { dividendYieldPct: 2, consensusGrowthPct: 5 },
    }));
    const reference = screenRealBoxStocks(strategy, stocks, await deps.readFinancialSnapshots(stocks.map(s => s.code)));
    expect(snapshot.strategyHits).toHaveLength(1);
    const [hit] = snapshot.strategyHits;
    for (const status of ['breakout', 'watching'] as const) {
      expect(hit[status].map(f => f.code)).toEqual(reference.items.filter(f => f.status === status).map(f => f.stockCode));
    }
    expect(hit.breakout[0]).toMatchObject({ code, volumeRatio: 2, profitGrowthPct: 11, roePct: 9 });
    expect(hit).toMatchObject({ totalScanned: 3, reportPeriod: '2025-12-31' });
    expect(snapshot.announcements.map(a => [a.code, a.url])).toEqual([[code, pdf(1)], [code, pdf(2)], [second, pdf(1)]]);
    expect(snapshot.positionAlerts[0]).toMatchObject({ latestPrice: 10.5, pnlPct: -4.55 });
    expect(snapshot.positionAlerts[0].alertReason).toMatch(/实盘已跟.*仅剩 2 天.*止损线/);
    expect(snapshot.positionAlerts[1]).toMatchObject({ holdDays: 14, alertReason: expect.stringContaining('已达约定持有天数') });
  });

  it('按各股行情日读取真实基本面，低股息与缺一致预期均不能通过对应门槛', async () => {
    const deps = dependencies();
    const lowYield = '600002', missingForecast = '600003';
    deps.readFrame.mockImplementation(async c => {
      const market = frame(c);
      if (c === lowYield) market.stock.bars.at(-1)!.date = days(70);
      return market;
    });
    const readDetails = deps.readPoolFundamentals.getMockImplementation()!;
    deps.readPoolFundamentals.mockImplementation(async (...args) => {
      const details = await readDetails(...args);
      if (details[lowYield]) details[lowYield].dividendYieldPct = 1.99;
      if (details[missingForecast]) details[missingForecast].consensusGrowthPct = null;
      return details;
    });
    const withForecast = { ...strategy, id: 'forecast', rules: { ...strategy.rules, minConsensusGrowthPct: 5 } };
    const snapshot = await collectBriefingSnapshot({ watchlistCodes: [code, lowYield, missingForecast],
      strategies: [strategy, withForecast] }, deps);

    expect(deps.readPoolFundamentals).toHaveBeenCalledTimes(2);
    expect(deps.readPoolFundamentals).toHaveBeenCalledWith([lowYield], { [lowYield]: 10.5 }, undefined,
      expect.objectContaining({ refDate: days(70) }));
    expect(snapshot.strategyHits[0].breakout.map(hit => hit.code)).toEqual([code, missingForecast]);
    expect(snapshot.strategyHits[1].breakout.map(hit => hit.code)).toEqual([code]);
    expect(snapshot.strategyHits[1].unavailableCount).toBe(1);
  });

  it('演示价、网络失败、缺失财报均不参与替补；纯账本到期提醒仍可读取', async () => {
    const deps = dependencies();
    deps.readFrame.mockImplementationOnce(async c => ({ ...frame(c), source: 'demo' }))
      .mockRejectedValueOnce(Error('离线'));
    deps.readCompanyAnnouncements.mockRejectedValue(Error('巨潮离线'));
    deps.readFinancialSnapshots.mockRejectedValue(Error('财报离线'));
    const s = await collectBriefingSnapshot({ watchlistCodes: [code, '600002', '600003'],
      positions: [{ ...position, holdDays: 11 }], strategies: [strategy] }, deps);
    expect(s.watchlistQuotes.map(q => q.code)).toEqual(['600003']);
    expect(deps.readFinancialSnapshots).toHaveBeenCalledWith(['600003']);
    expect(s.sources).toMatchObject({ quotesFailed: [code, '600002'], financialsLoaded: false,
      announcementsFailed: [code, '600002', '600003'] });
    expect(s.sources.notes.join(' ')).toContain('财报读取失败');
    expect(s.announcements).toEqual([]);
    expect(s.strategyHits[0]).toMatchObject({ breakout: [], watching: [], reportPeriod: null });
    expect(s.positionAlerts[0]).toMatchObject({ latestPrice: null, pnlPct: null, alertReason: '实盘已跟 · 已达约定持有天数' });
    const empty = await collectBriefingSnapshot({}, deps);
    expect(empty).toMatchObject({ watchlistQuotes: [], strategyHits: [], dataDate: null });
  });

  it('限取12只自选、额外6只持仓、6只公告；按最新数据日与501根窗口计算', async () => {
    const deps = dependencies();
    const codes = Array.from({ length: 24 }, (_, i) => String(600001 + i));
    const first = frame(code);
    first.stock.bars = Array.from({ length: 502 }, (_, i) => ({ ...first.stock.bars[0],
      date: days(i), high: i === 0 ? 100 : i === 1 ? 25 : 10, volume: 0 }));
    first.date = days(501);
    deps.readFrame.mockResolvedValueOnce(first);
    const s = await collectBriefingSnapshot({ watchlistCodes: codes.slice(0, 14),
      positions: codes.slice(14).map(c => ({ ...position, stockCode: c })) }, deps);
    expect(deps.readFrame).toHaveBeenCalledTimes(18);
    expect(deps.readCompanyAnnouncements).toHaveBeenCalledTimes(6);
    expect(s.dataDate).toBe(days(501));
    expect(s.watchlistQuotes[0]).toMatchObject({ volumeRatio5d: null, drawdownFrom2YHighPct: 60, isSuspended: true });
    expect(s.positionAlerts.at(-1)?.latestPrice).toBeNull();
  });

  it('按 UUID 重读归档，拒绝路径穿越和缺失快照，两个 latest 文件可独立重读', async () => {
    expect(await readLatestBriefingState()).toEqual({ briefing: null, snapshot: null });
    const s = await collectBriefingSnapshot({ watchlistCodes: [code] }, dependencies());
    for (const id of ['../latest-snapshot', '', 'a'.repeat(36), 'C:\\x']) {
      await expect(readBriefingSnapshot(id)).rejects.toThrow(/UUID/);
      await expect(saveBriefingResult({ snapshotId: id, items: [item] })).rejects.toThrow(/UUID/);
    }
    await expect(saveBriefingResult({ snapshotId: randomUUID(), items: [item] })).rejects.toThrow(/未找到对应的真实盘面素材快照/);
    const later = await collectBriefingSnapshot({}, dependencies());
    const saved = await saveBriefingResult({ snapshotId: s.id, items: [item, { ...item, priority: 1 }] });
    expect(saved.items.map(i => i.priority)).toEqual([1, 2]);
    expect(saved.items[0]).toMatchObject({ title: item.title.trim(), reason: item.reason.trim(), filingTitle: '披露文件1' });
    expect(await readBriefingSnapshot(s.id)).toEqual(s);
    expect(await readLatestBriefingState()).toEqual({ snapshot: later, briefing: saved });
    expect(JSON.parse(await readFile(join(dir, 'briefings', saved.id + '.json'), 'utf8'))).toEqual(saved);
  });

  it('拒绝伪造链接、跨股票引用与不合法条目，保留上次成功回写', async () => {
    const s = await collectBriefingSnapshot({ watchlistCodes: [code] }, dependencies());
    const save = (items: unknown[]) => saveBriefingResult({ snapshotId: s.id, items });
    const original = await save([item]);
    await expect(save([{ ...item, filingUrl: pdf(1) + '?other' }])).rejects.toThrow(/filingUrl 必须来自素材快照/);
    for (const patch of [{ stockCode: '600002' }, { stockCode: '123' }, { title: '短' },
      { title: '长'.repeat(61) }, { reason: '短' }, { reason: '长'.repeat(241) },
      { urgent: 'yes' }, { category: '其他' }, { evidenceType: 'rumor' }]) {
      await expect(save([{ ...item, ...patch }])).rejects.toThrow();
    }
    for (const items of [[], [item, item, item, item], [null]]) await expect(save(items)).rejects.toThrow();
    expect((await readLatestBriefingState()).briefing?.id).toBe(original.id);
  });

  it('原生工具读取指定快照，保存后只入队一次 briefing_updated，失败不入队', async () => {
    type Tool = { execute: (args: unknown) => Promise<Record<string, unknown>> };
    let tool!: Tool;
    let handler!: (req: unknown, res: unknown) => Promise<void>;
    const cleanups: (() => void)[] = [];
    const ctx = {
      inject: (_services: string[], setup: (ctx: unknown) => void) => setup(ctx),
      effect: (setup: () => void | (() => void)) => { const cleanup = setup(); if (cleanup) cleanups.push(cleanup); },
      tools: { register: (t: Tool & { name: string }) => {
        if (t.name === 'whaledesk_daily_briefing') tool = t;
        return () => {};
      } },
      webServer: { register: (r: { handler: typeof handler }) => { handler = r.handler; return () => {}; } },
      systemPrompt: { context: () => () => {}, section: () => () => {} },
    };
    apply(ctx);
    async function route(path: string, method: string, body?: unknown) {
      let result;
      await handler({ url: '/whaledesk-api/' + path, method, async *[Symbol.asyncIterator]() {
        if (body) yield JSON.stringify(body);
      } }, { writeHead: () => {}, end: (json: string) => { result = JSON.parse(json); } });
      return result;
    }
    try {
      const s = await collectBriefingSnapshot({ watchlistCodes: [code] }, dependencies());
      expect(await tool.execute({ action: 'read' })).toMatchObject({ ok: true, snapshot: { id: s.id } });
      await route('context', 'POST', { context: {}, watchlistCodes: [], strategies: [strategy], positions: [] });
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse(s.collectedAt) + 31 * 60_000);
      expect(await tool.execute({ action: 'read', snapshotId: s.id })).toMatchObject({ snapshot: { id: s.id } });
      expect(await tool.execute({ action: 'read' })).toMatchObject({ ok: true, snapshot: {
        watchlistQuotes: [], strategyHits: [{ strategyId: strategy.id }],
      } });
      expect(await route('briefing/collect', 'POST', {})).toMatchObject({ ok: true, snapshot: { strategyHits: [] } });
      expect(await tool.execute({ action: 'save', snapshotId: s.id, items: [] })).toMatchObject({ ok: false });
      expect(await tool.execute({ action: 'save', snapshotId: s.id, items: [item] })).toMatchObject({ ok: true });
      expect(await route('briefing', 'GET')).toMatchObject({ briefing: { snapshotId: s.id } });
      expect(await route('commands/consume', 'POST')).toEqual({ commands: [
        expect.objectContaining({ kind: 'briefing_updated' }),
      ] });
      expect(await route('commands/consume', 'POST')).toEqual({ commands: [] });
    } finally { cleanups.reverse().forEach(dispose => dispose()); }
  });
});
