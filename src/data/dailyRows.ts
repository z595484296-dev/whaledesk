import { marketCode } from './quoteFeed';
import type { KlineBar, StockInfo } from '../types';

export type DailyRow = [string, number, number, number, number, number, number | null];
export type Provider = 'tencent' | 'sina' | 'hithink' | 'eastmoney' | 'parquet';
export interface DailyRecord {
  code: string;
  name: string;
  board: StockInfo['board'];
  isST: boolean;
  provisionalDate?: string;
  latestDate: string;
  updatedAt: string;
  provider: Provider;
  bars: DailyRow[];
}
export type DividendMap = Record<string, { exDate: string; dividendPerShare: number }[]>;
export const dayMs = 86400000;
export function shanghaiDay(ms: unknown) {
  const n = typeof ms === 'bigint' ? Number(ms) : ms;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n < 4102444800000
    ? new Date(n + 28800000).toISOString().slice(0, 10)
    : '';
}
const knownDates = new Set<string>();
export function validDay(s: unknown): s is string {
  if (typeof s === 'string' && knownDates.has(s)) return true;
  if (typeof s !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(s)) return false;
  const t = Date.parse(s);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== s) return false;
  if (knownDates.size >= 8000) knownDates.clear();
  knownDates.add(s);
  return true;
}
export function tickerCode(value: unknown) {
  if (typeof value !== 'string') return '';
  const code = value.slice(0, 6);
  return marketCode(code) && value === code + (code.startsWith('6') ? '.SH' : '.SZ') ? code : '';
}
export function numeric(v: unknown): number | null {
  if (
    typeof v !== 'number' &&
    !(typeof v === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v.trim()))
  )
    return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
export function dailyRow(
  date: unknown,
  open: unknown,
  high: unknown,
  low: unknown,
  close: unknown,
  volume: unknown,
  amount?: unknown,
): DailyRow | null {
  const o = numeric(open),
    h = numeric(high),
    l = numeric(low),
    c = numeric(close),
    v = numeric(volume),
    a = numeric(amount);
  if (
    !validDay(date) ||
    o === null ||
    h === null ||
    l === null ||
    c === null ||
    v === null ||
    l <= 0 ||
    h < Math.max(o, c) ||
    l > Math.min(o, c) ||
    v < 0 ||
    (a !== null && a < 0)
  )
    return null;
  return [date, o, h, l, c, v, a];
}
export function mergeRows(first: DailyRow[], next: DailyRow[]) {
  const byDate = new Map(first.map((r) => [r[0], r]));
  for (const row of next) byDate.set(row[0], row);
  return [...byDate.values()].sort((a, b) => a[0].localeCompare(b[0])).slice(-520);
}
export function fromBar(b: KlineBar) {
  return dailyRow(b.date, b.open, b.high, b.low, b.close, b.volume, b.amount);
}
export function boardFor(code: string): StockInfo['board'] {
  return code.startsWith('68') ? '科创板' : code.startsWith('3') ? '创业板' : '主板';
}
export function awaitingCloseConfirmation(date?: string) {
  return !!date && Date.now() >= Date.parse(date + 'T15:00:00+08:00');
}
export function cachedStock(r: DailyRecord): StockInfo {
  const bars = r.bars.map(([date, open, high, low, close, volume, amount]) => ({
    date,
    open,
    high,
    low,
    close,
    volume,
    amount: amount ?? NaN,
    adjFactor: 1,
    isSuspended: volume === 0,
  }));
  return {
    dailyProvider: r.provider,
    dailyProvisionalDate: r.provisionalDate,
    code: r.code,
    name: r.name,
    pinyin: '',
    exchange: r.code.startsWith('6') ? 'SH' : 'SZ',
    board: r.board,
    industry: '',
    concepts: [],
    isST: r.isST,
    isLossMaking: false,
    isSuspendedToday: bars.at(-1)?.volume === 0,
    peTtm: null,
    pb: null,
    dividendYield: null,
    revenueGrowth: null,
    profitGrowth: null,
    consensusProfitGrowth: null,
    twoYearHigh: bars.length ? Math.max(...bars.slice(-500).map((b) => b.high)) : NaN,
    marketCapBillion: NaN,
    turnoverRate: null,
    bars,
    intraday: [],
    filings: [],
  };
}
