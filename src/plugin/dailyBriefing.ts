import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readCompanyAnnouncements } from '../data/companyHistory';
import { readFinancialSnapshots } from '../data/financialPool';
import { readPoolFundamentals } from '../data/fundamentals';
import { readFrame } from '../data/quoteFeed';
import { screenRealBoxStocks } from '../engine/realBoxScreener';
import type { FinancialSnapshot, StockInfo, Strategy } from '../types';
import { briefingCategories, briefingEvidenceTypes, type BriefingCollectionInput,
  type BriefingQuoteFact, type BriefingSnapshot, type BriefingStrategyHitFact,
  type BriefingPositionAlertFact, type DailyBriefingEnvelope, type DailyBriefingItem,
  type DailyBriefingRecord } from '../data/dailyBriefingTypes';

import { briefingDirectory as resolveDir, readBriefingJson as readJson, writeBriefingJson,
  computeNextScheduledSlot, markBriefingSavedForSchedule, readBriefingScheduleState } from './briefingScheduler';

let inputWrite = Promise.resolve();
export function saveBriefingInput(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('精选采集配置必须是对象');
  const input = raw as BriefingCollectionInput;
  if ((input.watchlistCodes !== undefined && (!Array.isArray(input.watchlistCodes) ||
      !input.watchlistCodes.every(code => typeof code === 'string'))) ||
      (input.strategies !== undefined && (!Array.isArray(input.strategies) ||
      !input.strategies.every(s => s && typeof s.id === 'string' && s.rules && typeof s.rules === 'object'))) ||
      (input.positions !== undefined && (!Array.isArray(input.positions) ||
      !input.positions.every(p => p && typeof p.stockCode === 'string' && /^\d{6}$/.test(p.stockCode) &&
        Number.isFinite(p.avgCost) && p.avgCost > 0 && Number.isInteger(p.holdDays) && p.holdDays >= 0)))) {
    throw Error('精选采集配置中的自选股、策略或持仓格式无效');
  }
  const { watchlistCodes, strategies, positions } = input;
  const write = inputWrite.then(() => writeBriefingJson('briefing-input.json', { watchlistCodes, strategies, positions }));
  inputWrite = write.catch(() => {});
  return write;
}

export async function readBriefingInput() {
  const input = await readJson<BriefingCollectionInput>(join(resolveDir(), 'briefing-input.json'));
  return input && Object.keys(input).length ? input : null;
}

// 先写不可变历史，再原子替换最新文件；并发读者始终看到完整 JSON。
async function persist(kind: 'snapshot' | 'briefing', record: BriefingSnapshot | DailyBriefingRecord) {
  const root = resolveDir();
  const archive = join(root, kind + 's');
  await mkdir(archive, { recursive: true });
  const json = JSON.stringify(record);
  await writeFile(join(archive, record.id + '.json'), json, { flag: 'wx' });
  await writeBriefingJson('latest-' + kind + '.json', record);
}

export async function readBriefingSnapshot(snapshotId?: string) {
  if (snapshotId === undefined) return readJson<BriefingSnapshot>(join(resolveDir(), 'latest-snapshot.json'));
  if (typeof snapshotId !== 'string' || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(snapshotId)) {
    throw Error('snapshotId 必须是有效的快照 UUID。');
  }
  return readJson<BriefingSnapshot>(join(resolveDir(), 'snapshots', snapshotId + '.json'));
}

// 无参读取保留原有两份归档的契约；指定预览时刻则返回完整的调度视图。
type BriefingRecords = Pick<DailyBriefingEnvelope, 'briefing' | 'snapshot'>;
export function readLatestBriefingState(): Promise<BriefingRecords>;
export function readLatestBriefingState(now: Date): Promise<DailyBriefingEnvelope>;
export async function readLatestBriefingState(now?: Date): Promise<BriefingRecords | DailyBriefingEnvelope> {
  const [briefing, snapshot] = await Promise.all([
    readJson<DailyBriefingRecord>(join(resolveDir(), 'latest-briefing.json')), readBriefingSnapshot(),
  ]);
  if (!now) return { briefing, snapshot };
  const schedule = await readBriefingScheduleState();
  return { briefing, snapshot, schedule, nextRun: computeNextScheduledSlot(now, schedule.config) };
}

function cleanCodes(codes: string[]) {
  return [...new Set(codes.filter(c => typeof c === 'string').map(c => c.trim()).filter(c => /^\d{6}$/.test(c)))];
}

async function mapLimited<T>(codes: string[], limit: number, read: (code: string) => Promise<T>) {
  const results: (T | null)[] = [];
  let next = 0;
  async function worker() {
    while (next < codes.length) {
      const i = next++;
      try { results[i] = await read(codes[i]); }
      catch { results[i] = null; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, codes.length) }, worker));
  return results;
}

function quoteFact(stock: StockInfo): BriefingQuoteFact | null {
  const last = stock.bars.at(-1)!;
  const prev = stock.bars.at(-2);
  if (!prev || !Number.isFinite(prev.close) || prev.close <= 0) return null;
  const prior = stock.bars.slice(-6, -1);
  const avg = prior.length === 5 ? prior.reduce((sum, b) => sum + b.volume, 0) / 5 : 0;
  const high = Math.max(...stock.bars.slice(-501).map(b => b.high));
  return { code: stock.code, name: stock.name, date: last.date, close: last.close,
    changePct: (last.close - prev.close) / prev.close * 100,
    volumeRatio5d: avg > 0 ? last.volume / avg : null,
    drawdownFrom2YHighPct: high > 0 ? (high - last.close) / high * 100 : null,
    isSuspended: Boolean(stock.isSuspendedToday || last.isSuspended || last.volume === 0) };
}

function strategyFacts(strategy: Strategy, stocks: StockInfo[], financials: Record<string, FinancialSnapshot>,
  missingQuotes: number): BriefingStrategyHitFact {
  const { items, counts } = screenRealBoxStocks(strategy, stocks, financials);
  const periods = [...new Set(items.flatMap(i => i.financial ? [i.financial.reportDate] : []))];
  const fact: BriefingStrategyHitFact = {
    strategyId: strategy.id, strategyName: strategy.name, poolPreset: strategy.rules.poolPreset ?? 'bluechip',
    totalScanned: stocks.length, unavailableCount: missingQuotes + counts.insufficient,
    reportPeriod: periods.length === 1 ? periods[0] : null, breakout: [], watching: [],
  };
  for (const i of items) {
    if (i.latestPrice === null || i.changePct === null) continue;
    const hit = { code: i.stockCode, name: i.stockName, close: i.latestPrice,
      changePct: i.changePct, boxAmplitudePct: i.boxAmplitudePct };
    if (i.status === 'breakout' && fact.breakout.length < 6) fact.breakout.push({ ...hit,
      volumeRatio: i.volumeRatio, profitGrowthPct: i.financial?.profitYoyPct ?? null, roePct: i.financial?.roePct ?? null });
    if (i.status === 'watching' && fact.watching.length < 6) fact.watching.push({ ...hit, distanceToUpperPct: i.distToBreakoutPct });
  }
  return fact;
}

type Position = NonNullable<BriefingCollectionInput['positions']>[number];
function positionFact(p: Position, stock?: StockInfo): BriefingPositionAlertFact {
  const latestPrice = stock?.bars.at(-1)?.close ?? null;
  const pnlPct = latestPrice === null ? null : +((latestPrice - p.avgCost) / p.avgCost * 100).toFixed(2);
  const maxHoldDays = p.maxHoldDays ?? null;
  const stopLossPct = p.stopLossPct ?? null;
  const holdDays = p.buyDate && stock && stock.bars[0].date <= p.buyDate && p.buyDate <= stock.bars.at(-1)!.date
    ? stock.bars.filter(b => b.date > p.buyDate!).length : p.holdDays;
  const left = maxHoldDays === null ? null : maxHoldDays - holdDays;
  const quote = stock && quoteFact(stock);
  const reasons = [];
  if (left !== null && left <= 0) reasons.push('已达约定持有天数');
  else if (left !== null && left <= 3) reasons.push(`距满期仅剩 ${left} 天`);
  if (pnlPct !== null && stopLossPct !== null && pnlPct < 0 && pnlPct <= -Math.abs(stopLossPct) + 1) {
    reasons.push('浮亏接近或触及止损线');
  }
  if (quote && !quote.isSuspended && Math.abs(quote.changePct) >= 5) {
    reasons.push(`当日大幅异动 ${quote.changePct > 0 ? '+' : ''}${quote.changePct.toFixed(2)}%`);
  }
  return { strategyId: p.strategyId, strategyName: p.strategyName, code: p.stockCode, name: stock?.name || p.stockName,
    avgCost: p.avgCost, latestPrice, pnlPct, holdDays, maxHoldDays, stopLossPct, realFollowed: p.realFollowed === true,
    alertReason: reasons.length ? (p.realFollowed ? '实盘已跟 · ' : '') + reasons.join(' · ') : null };
}

const providers = { readFrame, readFinancialSnapshots, readPoolFundamentals, readCompanyAnnouncements };
export async function collectBriefingSnapshot(input: BriefingCollectionInput, deps: Partial<typeof providers> = {}) {
  const source = { ...providers, ...deps };
  const watch = cleanCodes(input.watchlistCodes ?? []).slice(0, 12);
  const positions = (input.positions ?? []).map(p => ({ ...p, stockCode: p.stockCode.trim() }));
  for (const p of positions) {
    if (!/^\d{6}$/.test(p.stockCode) || !Number.isFinite(p.avgCost) || p.avgCost <= 0 ||
        !Number.isInteger(p.holdDays) || p.holdDays < 0) throw Error('模拟盘持仓代码、买入均价或持有天数无效');
  }
  const extra = cleanCodes(positions.map(p => p.stockCode)).filter(code => !watch.includes(code)).slice(0, 6);
  const codes = [...watch, ...extra];
  const noticeCodes = watch.slice(0, 6);
  const [frames, notices] = await Promise.all([
    mapLimited(codes, 4, async code => {
      const frame = await source.readFrame(code, 'none', 'day');
      const last = frame.stock.bars.at(-1);
      if (frame.source !== 'tencent' || frame.stock.code !== code || !last ||
          !Number.isFinite(last.close) || last.close <= 0) throw Error('无真实收盘价');
      return frame;
    }),
    mapLimited(noticeCodes, 3, code => source.readCompanyAnnouncements(code, 'recent')),
  ]);
  const stocks = frames.flatMap(f => f ? [f.stock] : []);
  const byCode = new Map(stocks.map(s => [s.code, s]));
  const quotesFailed = codes.filter(code => !byCode.has(code));
  const notes: string[] = [];
  const cached = frames.flatMap(f => f?.cached ? [f.stock.code] : []);
  if (cached.length) notes.push('腾讯返回最近缓存日K，以各股数据日为准：' + cached.join('、'));
  let financials: Record<string, FinancialSnapshot> = {};
  try { financials = await source.readFinancialSnapshots(stocks.map(s => s.code)); }
  catch { notes.push('东方财富最新已披露财报读取失败。'); }
  const missing = stocks.filter(s => !financials[s.code]);
  if (missing.length) notes.push('缺少已披露财报：' + missing.map(s => s.code).join('、'));
  const strategies = (input.strategies ?? []).filter(s => s.status === 'running' && s.kind === 'box_breakout');
  if (strategies.length) notes.push('策略仅扫描本次获取真实日K的自选股与持仓股，每个策略最多列出各六只突破与蓄势标的。');
  const latestDay = stocks.map(s => s.bars.at(-1)!.date).sort().at(-1) ?? null;
  let strategyStocks = stocks;
  if (strategies.some(({ rules }) =>
    (rules.minDividendYieldPct != null && !rules.disabledBlocks?.includes('dividend_yield')) ||
    (rules.minConsensusGrowthPct != null && !rules.disabledBlocks?.includes('consensus_growth')))) {
    // 用各股未复权收盘价及对应日期计算滚动股息率。
    const closesByDate = new Map<string, Record<string, number>>();
    for (const { code, bars } of stocks) {
      const { date, close } = bars.at(-1)!;
      const closes = closesByDate.get(date) ?? {};
      closes[code] = close;
      closesByDate.set(date, closes);
    }
    try {
      const batches = await Promise.all([...closesByDate].map(([refDate, closes]) =>
        source.readPoolFundamentals(Object.keys(closes), closes, undefined, { refDate, reports: financials })));
      const details = Object.assign({}, ...batches) as Awaited<ReturnType<typeof readPoolFundamentals>>;
      strategyStocks = stocks.map(stock => {
        const profile = details[stock.code];
        return profile ? { ...stock, verifiedFundamentals: {
          dividendYieldPct: profile.dividendYieldPct, consensusGrowthPct: profile.consensusGrowthPct,
        } } : stock;
      });
    } catch {
      notes.push('股息率或机构一致预期暂不可用。');
    }
  }
  const snapshot: BriefingSnapshot = {
    id: randomUUID(), collectedAt: new Date().toISOString(), dataDate: latestDay,
    watchlistQuotes: stocks.filter(s => watch.includes(s.code)).flatMap(s => {
      const fact = quoteFact(s);
      if (!fact) notes.push(s.code + ' 缺少前收盘价，无法计算涨跌幅。');
      return fact ? [fact] : [];
    }),
    strategyHits: strategies.map(s => strategyFacts(s, strategyStocks, financials, quotesFailed.length)),
    announcements: notices.flatMap((response, i) => {
      if (!response) return [];
      const code = noticeCodes[i];
      const cutoff = new Date(Date.parse(response.through) - 29 * 86400000).toISOString().slice(0, 10);
      const sorted = response.items.filter(a => a.code === code && a.published <= response.through && a.url)
        .sort((a, b) => b.published.localeCompare(a.published));
      const recent = sorted.filter(a => a.published >= cutoff);
      return (recent.length ? recent.slice(0, 2) : sorted.slice(0, 1)).map(a => ({
        id: a.id, title: a.title, url: a.url, date: a.published, code, name: byCode.get(code)?.name || code,
      }));
    }),
    positionAlerts: positions.map(p => positionFact(p, byCode.get(p.stockCode))),
    sources: { quotesOk: stocks.length, quotesFailed, announcementsOk: notices.filter(Boolean).length,
      announcementsFailed: noticeCodes.filter((_, i) => !notices[i]), financialsLoaded: Object.keys(financials).length > 0, notes },
  };
  await persist('snapshot', snapshot);
  return snapshot;
}

function checkedText(value: unknown, label: string, min: number, max: number) {
  if (typeof value !== 'string') throw Error(label + ' 必须是字符串');
  const text = value.trim();
  if ([...text].length < min || [...text].length > max) throw Error(`${label} 长度必须为 ${min}~${max} 字符`);
  return text;
}

function checkedItem(raw: unknown, index: number, snapshot: BriefingSnapshot): DailyBriefingItem {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('精选条目必须是对象');
  const value = raw as Record<string, unknown>;
  const category = briefingCategories.find(c => c === value.category);
  const evidenceType = briefingEvidenceTypes.find(t => t === value.evidenceType);
  if (!category || !evidenceType || typeof value.urgent !== 'boolean') throw Error('分类、依据类型或强提醒标记无效');
  const item: DailyBriefingItem = { priority: (index + 1) as DailyBriefingItem['priority'],
    category, evidenceType, urgent: value.urgent, title: checkedText(value.title, 'title', 4, 60),
    reason: checkedText(value.reason, 'reason', 10, 240) };
  const filing = snapshot.announcements.find(a => a.url === value.filingUrl);
  if (value.filingUrl !== undefined && !filing) throw Error('filingUrl 必须来自素材快照中的真实巨潮公告链接，禁止编造链接。');
  if (value.stockCode !== undefined && (typeof value.stockCode !== 'string' || !/^\d{6}$/.test(value.stockCode))) {
    throw Error('stockCode 必须是六位股票代码');
  }
  // 身份与跳转信息从同一证据行回填，避免把真实链接或策略挂在另一只股票上。
  type Evidence = { code?: string; name?: string; strategyId?: string; strategyName?: string };
  let rows: Evidence[];
  switch (evidenceType) {
    case 'stock': rows = snapshot.watchlistQuotes; break;
    case 'simulation': rows = snapshot.positionAlerts; break;
    case 'announcement': rows = filing ? [filing] : snapshot.announcements; break;
    case 'strategy': rows = snapshot.strategyHits.flatMap(s => [
      { strategyId: s.strategyId, strategyName: s.strategyName },
      ...[...s.breakout, ...s.watching].map(hit => ({ ...hit, strategyId: s.strategyId, strategyName: s.strategyName })),
    ]); break;
  }
  const matches = rows.filter(row =>
    (value.stockCode === undefined || row.code === value.stockCode) &&
    (value.stockName === undefined || row.name === value.stockName) &&
    (value.strategyId === undefined || row.strategyId === value.strategyId) &&
    (value.strategyName === undefined || row.strategyName === value.strategyName) &&
    (!filing || row.code === filing.code));
  if (!matches.length) throw Error('该精选条目的依据与素材快照不匹配');
  const row = matches[0];
  if (row.code && matches.every(r => r.code === row.code)) { item.stockCode = row.code; item.stockName = row.name; }
  if (row.strategyId && matches.every(r => r.strategyId === row.strategyId)) {
    item.strategyId = row.strategyId; item.strategyName = row.strategyName;
  }
  if (filing) { item.filingUrl = filing.url; item.filingTitle = filing.title; }
  return item;
}

let resultWrite = Promise.resolve();
export async function saveBriefingResult(input: { snapshotId: string; summary?: string; items: unknown[] }) {
  const snapshot = input.snapshotId !== undefined && await readBriefingSnapshot(input.snapshotId);
  if (!snapshot) throw Error('未找到对应的真实盘面素材快照，请先调用 whaledesk_daily_briefing(action="read") 获取真实素材后再保存。');
  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 3) throw Error('精选条目必须为 1~3 条');
  if (input.summary !== undefined && typeof input.summary !== 'string') throw Error('summary 必须是字符串');
  const record: DailyBriefingRecord = { id: randomUUID(), snapshotId: snapshot.id, dataDate: snapshot.dataDate,
    generatedAt: new Date().toISOString(), summary: input.summary?.trim(),
    items: input.items.map((item, i) => checkedItem(item, i, snapshot)) };
  const write = resultWrite.then(async () => {
    await persist('briefing', record);
    await markBriefingSavedForSchedule(snapshot, record);
  });
  resultWrite = write.catch(() => {});
  await write;
  return record;
}
