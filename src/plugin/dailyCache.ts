import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { coveredDividends, saveDividends } from './dividendCache';
import { atomicJson, cacheDir, readJson } from './cacheFiles';
import { prepareParquet, readStagedShard, shardId, type Tickers, type Progress } from './parquetSync';
import {
  boardFor,
  cachedStock,
  validDay,
  fromBar,
  mergeRows,
  shanghaiDay,
  type DailyRecord,
  type DividendMap,
} from '../data/dailyRows';
import { batchSnapshots, coldHistories, type History } from '../data/multiSourceDaily';
import { resolveHithinkApiKey } from '../data/hithink';
import { BLUECHIP_POOL_CODES, readQualityStockPool } from '../data/financialPool';
import { marketCode, readDailySeries } from '../data/quoteFeed';
import type { StockInfo } from '../types';

type Shard = Record<string, DailyRecord>;
type Meta = {
  mode: 'parquet' | 'http-fallback';
  marketTradeDate: string | null;
  cachedCount: number;
  freshCount: number;
  lastWarmAt: string | null;
  lastSyncSummary: string;
  lastError: string | null;
  parquetReleaseDate: string | null;
  closedDate?: string | null;
  pendingCloseCodes?: string[];
};
const initial: Meta = {
  mode: 'http-fallback',
  marketTradeDate: null,
  cachedCount: 0,
  freshCount: 0,
  lastWarmAt: null,
  lastSyncSummary: '',
  lastError: null,
  parquetReleaseDate: null,
};
const ids = Array.from({ length: 32 }, (_, i) => String(i).padStart(2, '0'));
const shardPath = (dir: string, id: string) => join(dir, 'shards', id + '.json');
const readShard = (dir: string, id: string) => readJson<Shard>(shardPath(dir, id), {});
const indexes = new Map<string, { signature: string; dates: Record<string, string>; pendingClose: string[] }>();
async function shardDates(dir: string, id: string, data?: Shard) {
  const path = shardPath(dir, id);
  const info = await stat(path).catch((e) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (!info) {
    indexes.delete(path);
    return {};
  }
  const signature = [info.ino, info.mtimeMs, info.size].join(':');
  const saved = indexes.get(path);
  if (!data && saved?.signature === signature) return saved.dates;
  const docs = data ?? (await readShard(dir, id));
  const dates = Object.fromEntries(
    Object.entries(docs)
      .filter(([c, r]) => r?.code === c && validDay(r.latestDate))
      .map(([c, r]) => [c, r.latestDate]),
  );
  if (indexes.size >= 64 && !saved) indexes.delete(indexes.keys().next().value!);
  const pendingClose = Object.values(docs)
    .filter((r) => r.provisionalDate && r.provisionalDate === r.latestDate)
    .map((r) => r.code);
  indexes.set(path, { signature, dates, pendingClose });
  return dates;
}
const metaLocks = new Map<string, Promise<void>>();
async function publishMeta(dir: string, patch: Partial<Meta>, signal?: AbortSignal) {
  const path = join(dir, 'meta.json');
  const task = (metaLocks.get(path) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      const meta = { ...(await readJson(path, initial)), ...patch };
      const dates: string[] = [];
      meta.pendingCloseCodes = [];
      for (const id of ids) {
        dates.push(...Object.values(await shardDates(dir, id)));
        meta.pendingCloseCodes.push(...(indexes.get(shardPath(dir, id))?.pendingClose ?? []));
      }
      if (meta.pendingCloseCodes.length) meta.closedDate = null;
      meta.cachedCount = dates.length;
      meta.marketTradeDate = dates.reduce((max, d) => (d > max ? d : max), meta.marketTradeDate ?? '') || null;
      meta.freshCount = dates.filter((d) => d === meta.marketTradeDate).length;
      await atomicJson(path, meta, signal);
    });
  metaLocks.set(path, task);
  try {
    await task;
  } finally {
    if (metaLocks.get(path) === task) metaLocks.delete(path);
  }
}
const shardLocks = new Map<string, Promise<void>>();
async function changeShard(dir: string, id: string, apply: (data: Shard) => void, signal?: AbortSignal) {
  const path = shardPath(dir, id);
  const task = (shardLocks.get(path) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      signal?.throwIfAborted();
      const data = await readShard(dir, id);
      apply(data);
      await atomicJson(path, data, signal);
      await shardDates(dir, id, data);
    });
  shardLocks.set(path, task);
  try {
    await task;
  } finally {
    if (shardLocks.get(path) === task) shardLocks.delete(path);
  }
}
let task: Promise<void> | undefined;
let phase: 'idle' | Parameters<Progress>[0] = 'idle';
let progress = { done: 0, total: 0, label: '' };
let error: string | null = null;
const report: Progress = (p, done, total, label) => {
  phase = p;
  progress = { done, total, label };
};
export async function getDailyCacheStatus() {
  const { pendingCloseCodes, ...meta } = await readJson<Meta>(join(cacheDir(), 'meta.json'), initial);
  return {
    ...meta,
    pendingCloseCount: pendingCloseCodes?.length ?? 0,
    mode: !meta.lastWarmAt && resolveHithinkApiKey() ? ('parquet' as const) : meta.mode,
    lastError: error ?? meta.lastError,
    phase,
    progress,
    running: !!task,
  };
}
export async function getCachedTickersMap() {
  return (await readJson(join(cacheDir(), 'tickers.json'), { items: {} as Tickers })).items;
}
export const getCachedDividendsMap = coveredDividends;
function decode(r: DailyRecord) {
  if (!r || !marketCode(r.code) || !Array.isArray(r.bars)) return null;
  if (!r.bars.length || r.bars.length > 520 || r.bars.at(-1)?.[0] !== r.latestDate) return null;
  let prior = '';
  for (const row of r.bars) {
    if (!Array.isArray(row) || row.length !== 7) return null;
    const [day, o, h, l, c, v, a] = row;
    if (
      !validDay(day) ||
      day <= prior ||
      !Number.isFinite(o) ||
      !Number.isFinite(c) ||
      !Number.isFinite(l) ||
      !Number.isFinite(h) ||
      l <= 0 ||
      l > Math.min(o, c) ||
      h < Math.max(o, c) ||
      !Number.isFinite(v) ||
      v < 0 ||
      (a !== null && (!Number.isFinite(a) || a < 0))
    )
      return null;
    prior = day;
  }
  return cachedStock(r);
}
export async function* cachedGroups(codes?: string[]) {
  const wanted = codes ? new Set(codes.filter(marketCode)) : undefined;
  const dir = cacheDir();
  for (const id of wanted ? new Set([...wanted].map(shardId)) : ids) {
    const data = await readShard(dir, id);
    const group: StockInfo[] = [];
    for (const [code, r] of Object.entries(data)) {
      if (code !== r.code || (wanted && !wanted.has(code))) continue;
      const stock = decode(r);
      if (stock) group.push(stock);
    }
    if (group.length) yield group;
  }
}
export async function readCachedStocks(codes: string[]) {
  const stocks: StockInfo[] = [];
  for await (const group of cachedGroups(codes)) stocks.push(...group);
  return stocks;
}
export async function readCachedStock(code: string) {
  return (await readCachedStocks([code]))[0] ?? null;
}
export async function readAllCachedStocks() {
  const all: StockInfo[] = [];
  for await (const group of cachedGroups()) all.push(...group);
  return all;
}
export async function cachedCodes() {
  const dir = cacheDir(),
    codes: string[] = [];
  for (const id of ids) codes.push(...Object.keys(await shardDates(dir, id)).filter(marketCode));
  return codes;
}
function put(data: Shard, h: History, names: Tickers, reset = false) {
  const today = shanghaiDay(Date.now());
  const input = h.bars.filter((row) => row[0] <= today);
  const prior = data[h.code],
    end = input.at(-1)?.[0];
  if (!end) return;
  const base = reset ? prior?.bars.filter((b) => b[0] > end) : prior?.bars;
  const bars = mergeRows(base ?? [], input);
  if (!bars.length) return;
  const name = h.name || names[h.code]?.name || prior?.name || h.code;
  data[h.code] = {
    code: h.code,
    name,
    board: boardFor(h.code),
    isST: /ST/i.test(name),
    latestDate: bars.at(-1)![0],
    provisionalDate:
      end < bars.at(-1)![0]
        ? prior?.provisionalDate
        : h.provider !== 'parquet' &&
            ('timestamp' in h && typeof h.timestamp === 'number' ? h.timestamp : Date.now()) <
              Date.parse(end + 'T15:00:00+08:00')
          ? end
          : undefined,
    provider: end < bars.at(-1)![0] ? prior.provider : h.provider,
    updatedAt: new Date().toISOString(),
    bars,
  };
}
export async function writeFetchedStocks(stocks: StockInfo[], signal?: AbortSignal) {
  const dir = cacheDir();
  for (const id of new Set(stocks.map((s) => shardId(s.code)))) {
    await changeShard(
      dir,
      id,
      (data) => {
        for (const s of stocks)
          if (marketCode(s.code) && shardId(s.code) === id)
            put(
              data,
              {
                code: s.code,
                name: s.name,
                provider: 'tencent',
                bars: s.bars.map(fromBar).filter((b) => b !== null),
              },
              {},
            );
      },
      signal,
    );
  }
  if (stocks.length) await publishMeta(dir, {}, signal);
}
export function needsDailySync(
  status: Pick<Meta, 'marketTradeDate' | 'closedDate' | 'cachedCount'> & { pendingCloseCount: number },
  latest: string,
  now = Date.now(),
) {
  return (
    !status.cachedCount ||
    status.marketTradeDate !== latest ||
    (now >= Date.parse(latest + 'T15:10:00+08:00') &&
      (status.pendingCloseCount > 0 || status.closedDate !== latest))
  );
}
export async function marketSessions(signal?: AbortSignal) {
  return (await readDailySeries('sh000300', 'none', 20, signal)).bars
    .filter((b) => b.volume > 0)
    .map((b) => b.date);
}
type Options = { forceFull?: boolean; codes?: string[]; signal?: AbortSignal };
async function sync(options: Options) {
  const dir = cacheDir(),
    signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();
  const key = resolveHithinkApiKey(),
    old = await readJson(join(dir, 'meta.json'), initial);
  const sessions = await marketSessions(signal).catch(() => {
    signal.throwIfAborted();
    return [] as string[];
  });
  const benchmark = sessions.at(-1),
    today = shanghaiDay(Date.now());
  let target = benchmark ?? '',
    release = old.parquetReleaseDate,
    mode: Meta['mode'] = 'http-fallback',
    warning: string | null = null;
  let names = await getCachedTickersMap();
  const touched = new Set<string>();
  if (key && !options.codes?.length) {
    await mkdir(join(dir, 'tmp'), { recursive: true });
    const temp = await mkdtemp(join(dir, 'tmp', 'sync-'));
    try {
      const idx = release ? sessions.indexOf(release) : -1;
      const withinWindow =
        idx >= 0
          ? sessions.length - 1 - idx <= 8
          : !benchmark && release && Date.parse(today) - Date.parse(release) <= 8 * 86400000;
      const full = options.forceFull || !old.cachedCount || !withinWindow;
      const pack = await prepareParquet(full ? 'daily-k' : 'daily-k-10d', key, temp, today, signal, report);
      if (release && pack.latest < release) throw Error('官方行情包早于已同步版本');
      for (const [i, id] of ids.entries()) {
        report('writing', i, 32, '正在保存日线分片');
        const staged = await readStagedShard(temp, id, signal);
        if (!staged.size && !full) continue;
        await changeShard(
          dir,
          id,
          (data) => {
            if (full) for (const c of Object.keys(data)) if (!pack.tickers[c]) delete data[c];
            for (const [code, bars] of staged) {
              put(data, { code, bars, name: pack.tickers[code].name, provider: 'parquet' }, pack.tickers, !!full);
              touched.add(code);
            }
          },
          signal,
        );
      }
      names = pack.tickers;
      const updatedAt = new Date().toISOString();
      await atomicJson(join(dir, 'tickers.json'), { updatedAt, items: names }, signal);
      await saveDividends('parquet', pack.latest, pack.events, dir, signal);
      release = pack.latest;
      target = target > release ? target : release;
      mode = 'parquet';
    } catch (e) {
      signal.throwIfAborted();
      warning = e instanceof Error ? e.message : '官方同步失败';
    } finally {
      await rm(temp, { force: true, recursive: true });
    }
  }
  let codes: string[];
  if (mode === 'parquet') codes = target === release ? [] : Object.keys(names);
  else if (options.codes?.length) codes = options.codes.filter(marketCode);
  else {
    const quality = await readQualityStockPool({ limit: 240, signal }).catch(() => {
      signal.throwIfAborted();
      warning = [warning, '绩优池暂不可用'].filter(Boolean).join('；');
      return { codes: [], financials: {} };
    });
    for (const r of Object.values(quality.financials) as { code: string; name: string }[])
      if (r.name) names[r.code] = { name: r.name, isST: /ST/i.test(r.name) };
    codes = [...BLUECHIP_POOL_CODES, ...quality.codes, ...(old.pendingCloseCodes ?? [])];
  }
  codes = [...new Set(codes)];
  const wanted = new Set(codes),
    prev = sessions.at(-2);
  const last = new Map<
    string,
    { date: string; close: number; previous?: [string, number]; provisional?: string }
  >();
  for (const id of new Set(codes.map(shardId))) {
    for (const r of Object.values(await readShard(dir, id))) {
      if (wanted.has(r.code) && r.bars.length) {
        const prior = r.bars.at(-2);
        last.set(r.code, {
          date: r.latestDate,
          close: r.bars.at(-1)![4],
          previous: prior ? [prior[0], prior[4]] : undefined,
          provisional: r.provisionalDate,
        });
      }
    }
  }
  report('syncing-http', 0, codes.length, '正在核对最新行情');
  const pending = codes.filter(
    (c) =>
      options.forceFull ||
      !target ||
      last.get(c)?.date !== target ||
      last.get(c)?.provisional === target ||
      target === today,
  );
  const reference = new Map<string, number>();
  for (const c of pending) {
    const end = last.get(c);
    if (options.forceFull || !end || !prev) continue;
    if (end.date === prev && end.provisional !== prev) reference.set(c, end.close);
    else if (end.date === target && end.previous?.[0] === prev) reference.set(c, end.previous[1]);
  }
  const append = [...reference.keys()];
  const updates = new Map<string, History>();
  const snaps = await batchSnapshots(append, signal, key);
  const closeTime = Date.parse(target + 'T15:00:00+08:00');
  for (const [c, s] of snaps) {
    const confirmed = Date.now() < closeTime || (s.timestamp !== null && s.timestamp >= closeTime);
    if (
      confirmed &&
      !s.suspended &&
      s.bars[0][0] === target &&
      Math.abs(reference.get(c)! - s.prevClose) <= 0.015000001
    )
      updates.set(c, s);
  }
  const cold = pending.filter((c) => !updates.has(c));
  // 官方覆盖的停牌或长期无成交标的留待下一期官方包补齐。
  if (mode === 'http-fallback')
    await coldHistories(cold, key, signal, (h) => {
      updates.set(h.code, h);
      report('syncing-http', updates.size, pending.length, '正在补齐未复权日线');
    });
  const unnamed = [...updates.values()].filter((h) => !h.name && !names[h.code]).map((h) => h.code);
  if (unnamed.length)
    for (const [code, snap] of await batchSnapshots(unnamed, signal, key)) {
      if (snap.name) names[code] = { name: snap.name, isST: /ST/i.test(snap.name) };
    }
  for (const id of new Set([...updates.keys()].map(shardId))) {
    await changeShard(
      dir,
      id,
      (data) => {
        for (const h of updates.values())
          if (shardId(h.code) === id) {
            put(data, h, names);
            touched.add(h.code);
            const r = data[h.code];
            if (r?.name && r.name !== h.code) names[h.code] = { name: r.name, isST: r.isST };
          }
      },
      signal,
    );
  }
  if (mode === 'http-fallback')
    await atomicJson(join(dir, 'tickers.json'), { updatedAt: new Date().toISOString(), items: names }, signal);
  const dates: string[] = [];
  for (const id of ids) dates.push(...Object.values(await shardDates(dir, id)));
  if (!target) target = dates.reduce((a, b) => (a > b ? a : b), '');
  if (!dates.length && codes.length) throw Error('各行情源均未取得有效日线');
  const freshCount = dates.filter((d) => d === target).length;
  const missing = pending.filter(
    (c) =>
      updates.get(c)?.bars.at(-1)?.[0] !== target &&
      (last.get(c)?.date !== target || last.get(c)?.provisional === target),
  ).length;
  if (missing && mode === 'http-fallback')
    warning = [warning, missing + ' 只暂缺最新日线'].filter(Boolean).join('；');
  const now = new Date();
  const meta: Meta = {
    mode: options.codes && old.parquetReleaseDate ? old.mode : mode,
    marketTradeDate: target || null,
    cachedCount: dates.length,
    freshCount,
    lastWarmAt: now.toISOString(),
    lastSyncSummary: '本次更新 ' + touched.size + ' 只',
    lastError: warning,
    parquetReleaseDate: release,
    closedDate:
      !options.codes &&
      now.getTime() >= Date.parse(target + 'T15:10:00+08:00') &&
      freshCount &&
      !warning &&
      (!key || release === target)
        ? target
        : old.closedDate,
  };
  await publishMeta(dir, meta, signal);
}
export function warmDailyCache(options: Options = {}) {
  if (task) return task;
  error = null;
  report('syncing-http', 0, 0, '正在检查交易日');
  task = sync(options)
    .catch(async (e) => {
      error = options.signal?.aborted ? '同步已取消' : e instanceof Error ? e.message : '同步失败';
      if (!options.signal?.aborted) await publishMeta(cacheDir(), { lastError: error }).catch(() => {});
      throw e;
    })
    .finally(() => {
      phase = 'idle';
      progress = { done: 0, total: 0, label: '' };
      task = undefined;
    });
  return task;
}
