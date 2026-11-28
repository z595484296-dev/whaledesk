import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { afterEach, beforeEach, describe, it } from 'vitest';
import type { BriefingSnapshot } from '../data/dailyBriefingTypes';
import { computeBriefingFingerprint, computeNextScheduledSlot, defaultBriefingScheduleConfig,
  findDueBriefingSlot, normalizeScheduleConfig, readBriefingScheduleState, runScheduledBriefingCheck,
  updateBriefingScheduleConfig } from './briefingScheduler';
import { readBriefingInput, readLatestBriefingState, saveBriefingInput, saveBriefingResult } from './dailyBriefing';
import { apply } from './host';

const at = (time: string, date = '2026-11-23') => new Date(date + 'T' + time + ':00+08:00');
const offline = async () => { throw Error('offline'); };
const deps = { readFrame: offline, readFinancialSnapshots: offline, readCompanyAnnouncements: offline };
const notices = (id = 'notice') => ({ ...deps, readCompanyAnnouncements: async (code: string) => ({
  code, kind: 'recent' as const, source: '巨潮资讯', through: '2026-11-20',
  items: [{ id, code, title: '董事会公告', published: '2026-11-20', url: 'https://example.org/notice.pdf' }],
}) });
const item = { category: '业绩公告', urgent: false, evidenceType: 'announcement',
  title: '核对董事会公告', reason: '请核对公司当日披露的董事会公告及其原文。' };

describe('鲸盘精选定时调度', () => {
  let dir: string;
  let previousDir: string | undefined;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'whaledesk-scheduler-test-'));
    previousDir = process.env.WHALEDESK_BRIEFING_DIR;
    process.env.WHALEDESK_BRIEFING_DIR = dir;
  });
  afterEach(async () => {
    if (previousDir === undefined) delete process.env.WHALEDESK_BRIEFING_DIR;
    else process.env.WHALEDESK_BRIEFING_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  });

  it('配置默认值、空选择、排序、校验与并发更新', async () => {
    assert.deepEqual(defaultBriefingScheduleConfig(), { enabled: true, slots: ['premarket', 'close'], catchUpMissed: true, skipWeekends: true });
    assert.deepEqual(normalizeScheduleConfig(null), defaultBriefingScheduleConfig());
    assert.deepEqual(normalizeScheduleConfig({ slots: ['close', 7, 'midday', 'close', 'premarket'] }).slots, ['premarket', 'midday', 'close']);
    assert.throws(() => updateBriefingScheduleConfig({ enabled: 'true' }));
    await Promise.all([updateBriefingScheduleConfig({ slots: [] }), updateBriefingScheduleConfig({ enabled: false })]);
    const { config } = await readBriefingScheduleState();
    assert.deepEqual(config, { ...defaultBriefingScheduleConfig(), enabled: false, slots: [] });
    assert.equal(computeNextScheduledSlot(at('10:00'), config), null);
  });

  it('按上海分钟判定三个档位、补跑宽限和最后一次尝试', async () => {
    const state = await updateBriefingScheduleConfig({ slots: ['premarket', 'midday', 'close'] });
    assert.equal(findDueBriefingSlot(at('09:14'), state), null);
    assert.equal(findDueBriefingSlot(new Date('2026-11-23T01:15:59Z'), state)?.slotKey, '2026-11-23@09:15');
    assert.equal(findDueBriefingSlot(at('11:35'), state)?.slot, 'midday');
    assert.equal(findDueBriefingSlot(at('15:09'), state)?.slot, 'midday');
    const due = findDueBriefingSlot(at('22:00'), state)!;
    assert.equal(due.slot, 'close');
    assert.equal(due.isCatchUp, true);
    for (const key of ['lastCompletedSlotKey', 'lastAttemptSlotKey']) {
      assert.equal(findDueBriefingSlot(at('22:00'), { ...state, [key]: due.slotKey }), null);
    }
    const strict = await updateBriefingScheduleConfig({ catchUpMissed: false });
    assert.equal(findDueBriefingSlot(at('15:20'), strict)?.isCatchUp, false);
    assert.equal(findDueBriefingSlot(at('15:21'), strict), null);
    assert.equal(findDueBriefingSlot(at('11:35'), await updateBriefingScheduleConfig({ enabled: false })), null);
  });

  it('跨上海午夜、周末、年界计算严格晚于当前分钟的下一档', async () => {
    const state = await readBriefingScheduleState();
    const { config } = state;
    assert.equal(computeNextScheduledSlot(at('09:15'), config)?.displayText, '今天 15:10（收盘后）');
    assert.equal(computeNextScheduledSlot(at('15:10'), config)?.displayText, '明天 09:15（盘前）');
    assert.equal(computeNextScheduledSlot(at('15:10', '2026-11-20'), config)?.displayText, '周一 09:15（盘前）');
    for (const date of ['2026-11-21', '2026-11-22']) assert.equal(findDueBriefingSlot(at('18:00', date), state), null);
    assert.equal(computeNextScheduledSlot(new Date('2026-11-22T16:05:00Z'), config)?.date, '2026-11-23');
    assert.equal(computeNextScheduledSlot(at('20:00', '2026-12-31'), config)?.date, '2027-01-01');
    assert.equal(findDueBriefingSlot(at('18:00', '2026-11-21'),
      { ...state, config: { ...config, skipWeekends: false } })?.slot, 'close');
  });

  it('缺少配置使用六只兜底股；断网只落一次跳过记录，不更新已完成指纹', async () => {
    const codes: string[] = [];
    const result = await runScheduledBriefingCheck({ now: at('18:00'), deps: { ...deps,
      readFrame: async code => { codes.push(code); return offline(); } } });
    assert.deepEqual(codes.sort(), ['000725', '300760', '600011', '600660', '600900', '601088']);
    assert.deepEqual(result, { triggered: false, outcome: 'skipped_no_data' });
    const state = await readBriefingScheduleState();
    assert.equal(state.lastAttemptSlotKey, '2026-11-23@15:10');
    assert.equal(state.lastMaterialFingerprint, null);
    assert.equal(state.lastDispatchedSnapshotId, null);
    assert.deepEqual(await runScheduledBriefingCheck({ now: at('22:00'), deps }), { triggered: false });
    await updateBriefingScheduleConfig({ slots: ['premarket'] });
    assert.deepEqual(await runScheduledBriefingCheck({ now: at('22:00'), deps }), { triggered: false });
  });

  it('真实素材派发、保存后标记完成、相同素材跳过、变化后重新派发', async () => {
    const input = { watchlistCodes: ['600011'], positions: [], strategies: [] };
    await saveBriefingInput(input);
    assert.deepEqual(await readBriefingInput(), input);
    assert.throws(() => saveBriefingInput({ positions: [null] }));
    const results = await Promise.all([1, 2].map(() => runScheduledBriefingCheck({ now: at('09:15'), deps: notices() })));
    assert.equal(results.filter(r => r.triggered).length, 1);
    const sent = results.find(r => r.triggered)!;
    assert.ok(sent.triggered);
    assert.ok(sent.prompt.includes(sent.snapshot.id) && sent.prompt.includes('action="read"') && sent.prompt.includes('action="save"'));
    assert.equal((await readBriefingScheduleState()).lastMaterialFingerprint, null);
    await saveBriefingResult({ snapshotId: sent.snapshot.id, items: [item] });
    const saved = await readLatestBriefingState(at('09:16'));
    assert.equal(saved.schedule.lastOutcome, 'completed');
    assert.equal(saved.schedule.lastCompletedSlotKey, sent.slotKey);
    assert.equal(saved.schedule.lastMaterialFingerprint, computeBriefingFingerprint(sent.snapshot));
    assert.deepEqual(await runScheduledBriefingCheck({ now: at('15:10'), deps: notices() }), { triggered: false, outcome: 'skipped_unchanged' });
    assert.equal((await readBriefingScheduleState()).lastCompletedSlotKey, sent.slotKey);
    assert.equal((await runScheduledBriefingCheck({ now: at('09:15', '2026-11-24'), deps: notices('changed') })).triggered, true);
  });

  it('兼容历史精选缺少指纹，且独立配置变更不会被较晚的采集覆盖', async () => {
    await saveBriefingInput({ watchlistCodes: ['600011'] });
    const sent = await runScheduledBriefingCheck({ now: at('09:15'), deps: notices() });
    assert.ok(sent.triggered);
    await saveBriefingResult({ snapshotId: sent.snapshot.id, items: [item] });
    await rm(join(dir, 'schedule.json'));
    assert.equal((await runScheduledBriefingCheck({ now: at('15:10'), deps: notices() })).triggered, false);
    assert.equal((await readBriefingScheduleState()).lastOutcome, 'skipped_unchanged');
    const changed = await runScheduledBriefingCheck({ now: at('15:10', '2026-11-24'), deps: {
      ...notices(), readFrame: async () => { await updateBriefingScheduleConfig({ enabled: false }); return offline(); },
    } });
    assert.deepEqual(changed, { triggered: false });
    assert.equal((await readBriefingScheduleState()).config.enabled, false);
  });

  it('四类指纹与排序、采集时刻无关，对每类事实的变化敏感', async () => {
    const q = { date: '2026-11-20', name: '', close: 10, changePct: 1, volumeRatio5d: null, drawdownFrom2YHighPct: null, isSuspended: false };
    const h = { name: '', close: 10, changePct: 1, boxAmplitudePct: null, volumeRatio: null, profitGrowthPct: null, roePct: null };
    const p = { strategyId: 'a', strategyName: '', name: '', avgCost: 10, latestPrice: 9, holdDays: 4, maxHoldDays: null, stopLossPct: null, realFollowed: false };
    const s: BriefingSnapshot = { id: 'first', collectedAt: '', dataDate: q.date,
      watchlistQuotes: ['a', 'b'].map(code => ({ ...q, code })),
      announcements: ['n1', 'n2'].map(id => ({ id, code: 'a', name: '', title: '', date: q.date, url: '' })),
      positionAlerts: ['a', 'b'].map(code => ({ ...p, code, alertReason: null, pnlPct: -10 })),
      strategyHits: ['x', 'y'].map(strategyId => ({ strategyId, strategyName: '', poolPreset: '', totalScanned: 0,
        unavailableCount: 0, reportPeriod: null, breakout: ['a', 'b'].map(code => ({ ...h, code })), watching: [] })),
      sources: { quotesOk: 2, quotesFailed: [], announcementsOk: 2, announcementsFailed: [], financialsLoaded: false, notes: [] } };
    const hash = computeBriefingFingerprint(s);
    const shuffled = structuredClone(s);
    shuffled.id = 'second'; shuffled.collectedAt = 'later';
    shuffled.announcements.reverse(); shuffled.watchlistQuotes.reverse(); shuffled.positionAlerts.reverse();
    shuffled.strategyHits.reverse().forEach(hit => hit.breakout.reverse());
    assert.equal(computeBriefingFingerprint(shuffled), hash);
    for (const patch of [{ dataDate: null }, { watchlistQuotes: [] }, { strategyHits: [] }, { announcements: [] }, { positionAlerts: [] }]) {
      assert.notEqual(computeBriefingFingerprint({ ...s, ...patch }), hash);
    }
  });

  it('采集错误落盘且同档不再唤醒，卸载期间完成的检查不派发', async () => {
    await writeFile(join(dir, 'briefing-input.json'), 'invalid json');
    assert.deepEqual(await runScheduledBriefingCheck({ now: at('09:15'), deps }), { triggered: false, outcome: 'error' });
    assert.deepEqual(await runScheduledBriefingCheck({ now: at('09:17'), deps }), { triggered: false });
    await saveBriefingInput({ watchlistCodes: ['600011'] });
    let active = true;
    const stopped = await runScheduledBriefingCheck({ now: at('15:10'), isActive: () => active,
      deps: { ...notices(), readFrame: async () => { active = false; return offline(); } } });
    assert.deepEqual(stopped, { triggered: false });
    assert.equal((await readBriefingScheduleState()).lastAttemptSlotKey, '2026-11-23@09:15');
  });

  it('Host 从 context 到定时派发，再由原生 read/save 回写，只下发静默刷新', async () => {
    mock.timers.enable({ apis: ['Date'], now: at('16:00') });
    let boot!: () => Promise<void>;
    const startup = mock.method(globalThis, 'setTimeout', (callback: typeof boot, delay: number) => {
      if(delay===8000) boot = callback;
      return { unref() {} };
    });
    let tick!: typeof boot;
    const interval = mock.method(globalThis, 'setInterval', (callback: typeof boot, delay: number) => {
      if(delay===60000) tick = callback;
      return { unref() {} };
    });
    const fetchHook = mock.method(globalThis, 'fetch', offline);
    const cleanup: (() => void)[] = [];
    let execute!: (args: object) => Promise<any>;
    let handler!: (req: object, res: object) => Promise<void>;
    const ctx = {
      effect(setup: () => void | (() => void)) { const off = setup(); if (off) cleanup.push(off); },
      inject(_: string[], setup: (context: unknown) => void) { setup(ctx); },
      webServer: { register(route: { handler: typeof handler }) { handler = route.handler; return () => {}; } },
      tools: { register(tool: { name: string; execute: typeof execute }) {
        if (tool.name === 'whaledesk_daily_briefing') execute = tool.execute;
        return () => {};
      } },
      systemPrompt: { section: () => () => {}, context: () => () => {} },
    };
    async function route(path: string, method: string, body?: object) {
      let result;
      await handler({ method, url: '/whaledesk-api/' + path, async *[Symbol.asyncIterator]() {
        if (body) yield JSON.stringify(body);
      } }, { writeHead: (code: number) => assert.equal(code, 200), end: (json: string) => { result = JSON.parse(json); } });
      return result as any;
    }
    try {
      apply(ctx);
      const input = { watchlistCodes: [], positions: [{ stockCode: '600011', stockName: '华能国际',
        strategyId: 's', strategyName: '模拟策略', avgCost: 10, holdDays: 10, maxHoldDays: 10 }] };
      await route('context', 'POST', { context: {}, briefingInput: input });
      assert.deepEqual(await readBriefingInput(), input);
      const config = await route('briefing/schedule', 'POST', { slots: ['close'] });
      assert.equal(config.nextRun.displayText, '明天 15:10（收盘后）');
      await boot();
      const { commands } = await route('commands/consume', 'POST');
      assert.deepEqual(commands.map((c: { kind: string }) => c.kind), ['run_scheduled_briefing']);
      const { snapshotId, slotKey } = commands[0].directAction;
      assert.equal(slotKey, '2026-11-23@15:10');
      const { snapshot } = await execute({ action: 'read', snapshotId });
      assert.equal(snapshot.id, snapshotId);
      assert.ok(snapshot.positionAlerts[0].alertReason);
      assert.equal((await execute({ action: 'save', snapshotId, items: [{ ...item,
        title: '持仓达到约定天数', reason: '模拟账本记录显示持仓已到约定期限。', category: '持仓预警', evidenceType: 'simulation' }] })).ok, true);
      const updates = await route('commands/consume', 'POST');
      assert.deepEqual(updates.commands.map((c: { kind: string; silent: boolean }) => [c.kind, c.silent]), [['briefing_updated', true]]);
      const envelope = await route('briefing', 'GET');
      assert.equal(envelope.schedule.lastOutcome, 'completed');
      assert.equal(envelope.briefing.snapshotId, snapshotId);
      mock.timers.setTime(at('16:00', '2026-11-24').getTime());
      input.positions[0].maxHoldDays = 12;
      await route('context', 'POST', { context: {}, briefingInput: input });
      await tick();
      assert.equal((await readBriefingScheduleState()).lastOutcome, 'dispatched');
      await route('briefing/schedule', 'POST', { enabled: false });
      assert.deepEqual((await route('commands/consume', 'POST')).commands, []);
      assert.match((await readBriefingScheduleState()).lastMessage ?? '', /已取消/);
    } finally {
      cleanup.reverse().forEach(off => off());
      startup.mock.restore();
      interval.mock.restore();
      fetchHook.mock.restore();
      mock.timers.reset();
    }
  });

  it('Host 首次检查前和周期检查启动后均完整取消并 unref', async () => {
    await updateBriefingScheduleConfig({ enabled: false });
    type Handle = { ms: number; callback: () => Promise<void>; unreferenced: boolean; unref(): void };
    const active = new Set<Handle>();
    const hooks: { mock: { restore(): void } }[] = (['setTimeout', 'setInterval'] as const).map(name => mock.method(globalThis, name,
      (callback: Handle['callback'], ms: number) => {
        const h = { ms, callback, unreferenced: false, unref() { this.unreferenced = true; } };
        active.add(h); return h;
      }));
    for (const name of ['clearTimeout', 'clearInterval'] as const) hooks.push(mock.method(globalThis, name, (h: Handle) => active.delete(h)));
    try {
      for (const start of [false, true]) {
        const cleanup: (() => void)[] = [];
        apply({ inject: () => {}, effect: setup => { const off = setup(); if (off) cleanup.push(off); } });
        try {
          const [boot] = active;
          assert.equal(boot.ms, 8000);
          assert.equal(boot.unreferenced, true);
          if (start) {
            await boot.callback();
            assert.ok([...active].some(h => h.ms === 60000 && h.unreferenced));
          }
        } finally { cleanup.reverse().forEach(off => off()); }
        assert.equal(active.size, 0);
      }
      assert.equal(JSON.parse(await readFile(join(dir, 'schedule.json'), 'utf8')).lastOutcome, 'idle');
    } finally { hooks.forEach(h => h.mock.restore()); }
  });
});
