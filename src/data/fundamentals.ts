import { join } from 'node:path';
import { coveredDividends, saveDividends } from '../plugin/dividendCache';
import { atomicJson, cacheDir, readJson } from '../plugin/cacheFiles';
import { readAvailableFinancialSnapshots } from './financialPool';
import { dayMs, numeric, shanghaiDay, validDay, type DividendMap } from './dailyRows';
import { marketCode } from './quoteFeed';
import type { FinancialSnapshot } from '../types';

type Row = Record<string, unknown>;
type Options = { fetcher?: typeof fetch; dir?: string; refDate?: string; signal?: AbortSignal; now?: number };
const codesOf = (codes: string[]) => [...new Set(codes.filter(marketCode))];
const rounded = (n: number) => Number(n.toFixed(2));
const clean = (v: unknown) => (typeof v === 'string' && v.trim() && v.trim() !== '-' ? v.trim() : null);
function profile(row: Row = {}) {
  const actual = numeric(row.EPS1),
    forecast = numeric(row.EPS2);
  const ae = row.YEAR_MARK1 === 'A' && row.YEAR_MARK2 === 'E';
  return {
    consensusGrowthPct:
      ae && actual !== null && actual > 0 && forecast !== null
        ? rounded(((forecast - actual) / actual) * 100)
        : null,
    ratingOrgNum: numeric(row.RATING_ORG_NUM),
    ratingBuyNum: numeric(row.RATING_BUY_NUM),
    ratingAddNum: numeric(row.RATING_ADD_NUM),
    targetPriceMin: numeric(row.DEC_AIMPRICEMIN),
    targetPriceMax: numeric(row.DEC_AIMPRICEMAX),
    epsActualYear: row.YEAR_MARK1 === 'A' ? numeric(row.YEAR1) : null,
    epsForecastYear: row.YEAR_MARK2 === 'E' ? numeric(row.YEAR2) : null,
    epsForecast: row.YEAR_MARK2 === 'E' ? forecast : null,
    industry: clean(row.INDUSTRY_BOARD),
    concepts: [
      ...new Set(
        (clean(row.CONCEPTINDEX_BOARD) ?? '')
          .split(/[,，]/)
          .map((s) => s.trim().replace(/_+$/, '').trim())
          .filter(Boolean),
      ),
    ],
  };
}
type Profile = ReturnType<typeof profile>;
interface Entry {
  until: number;
  row: Row;
}
const memory = new Map<string, Entry>();
const ttl = 6 * 3600000;
async function query(reportName: string, batch: string[], extra: string, options: Options) {
  const filter = '(SECURITY_CODE in (' + batch.map((c) => '"' + c + '"').join(',') + '))' + extra;
  const all: Row[] = [];
  for (let page = 1; ; page++) {
    const columns =
      reportName === 'RPT_SHAREBONUS_DET'
        ? 'SECURITY_CODE,REPORT_DATE,EX_DIVIDEND_DATE,PRETAX_BONUS_RMB,ASSIGN_PROGRESS'
        : 'SECURITY_CODE,YEAR_MARK1,YEAR_MARK2,YEAR1,YEAR2,EPS1,EPS2,RATING_ORG_NUM,RATING_BUY_NUM,RATING_ADD_NUM,DEC_AIMPRICEMIN,DEC_AIMPRICEMAX,INDUSTRY_BOARD,CONCEPTINDEX_BOARD';
    const params = new URLSearchParams({
      reportName,
      filter,
      columns,
      source: 'WEB',
      client: 'WEB',
      pageSize: '200',
      pageNumber: String(page),
    });
    const timeout = AbortSignal.timeout(8000);
    const response = await (options.fetcher ?? fetch)(
      'https://datacenter-web.eastmoney.com/api/data/v1/get?' + params,
      { signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout },
    );
    if (!response.ok) throw Error('东方财富数据请求失败');
    const body = await response.json();
    const data = body?.result?.data,
      pages = body?.result?.pages;
    if (
      body.success !== true ||
      (body.code != null && body.code !== 0) ||
      !Array.isArray(data) ||
      !Number.isSafeInteger(pages) ||
      pages < 0 ||
      (!data.length && (page > 1 || pages > 1 || body.result.count > 0)) ||
      data.some((r) => !r || typeof r !== 'object' || !batch.includes(r.SECURITY_CODE))
    )
      throw Error('东方财富数据分页无效');
    all.push(...data);
    if (page >= pages) return all;
  }
}
export async function readDividendYields(
  codes: string[],
  closes: Record<string, number | null>,
  cached?: DividendMap,
  options: Options = {},
) {
  const ref = options.refDate ?? shanghaiDay(options.now ?? Date.now());
  if (!validDay(ref)) throw Error('股息率参考日期无效');
  const cutoff = new Date(Date.parse(ref) - 365 * dayMs).toISOString().slice(0, 10);
  const covered = cached ?? (await coveredDividends(ref, options.dir));
  const result: Record<string, number | null> = {},
    missing: string[] = [];
  function calculate(code: string, events: DividendMap[string]) {
    const close = closes[code];
    if (!(typeof close === 'number' && Number.isFinite(close) && close > 0)) return null;
    let total = 0;
    for (const event of events) {
      if (!event || !validDay(event.exDate)) return null;
      if (event.exDate <= cutoff || event.exDate > ref) continue;
      if (!Number.isFinite(event.dividendPerShare) || event.dividendPerShare < 0) return null;
      total += event.dividendPerShare;
    }
    return rounded((total / close) * 100);
  }
  for (const code of codesOf(codes)) {
    result[code] = null;
    if (Array.isArray(covered[code])) result[code] = calculate(code, covered[code]);
    else missing.push(code);
  }
  const verified: DividendMap = {};
  for (let i = 0; i < missing.length; i += 30) {
    const batch = missing.slice(i, i + 30);
    try {
      const rows = await query('RPT_SHAREBONUS_DET', batch, "(EX_DIVIDEND_DATE>='" + cutoff + "')", options);
      const events: DividendMap = Object.fromEntries(batch.map((code) => [code, []]));
      const seen = new Set<string>();
      const incomplete = new Set<string>();
      for (const r of rows) {
        if (!clean(r.ASSIGN_PROGRESS)) incomplete.add(String(r.SECURITY_CODE));
        if (r.ASSIGN_PROGRESS !== '实施分配') continue;
        const code = String(r.SECURITY_CODE),
          date = String(r.EX_DIVIDEND_DATE ?? '').slice(0, 10),
          bonus = numeric(r.PRETAX_BONUS_RMB);
        const id = [code, date, r.REPORT_DATE, bonus].join('|');
        if (!seen.has(id))
          events[code].push({ exDate: date, dividendPerShare: bonus === null ? NaN : bonus / 10 });
        seen.add(id);
      }
      for (const code of batch) {
        if (incomplete.has(code)) continue;
        result[code] = calculate(code, events[code]);
        if (
          events[code].every(
            (e) => validDay(e.exDate) && Number.isFinite(e.dividendPerShare) && e.dividendPerShare >= 0,
          )
        )
          verified[code] = events[code];
      }
    } catch {
      options.signal?.throwIfAborted();
    }
  }
  if (Object.keys(verified).length)
    await saveDividends('eastmoney', ref, verified, options.dir, options.signal).catch(() =>
      options.signal?.throwIfAborted(),
    );
  return result;
}
export async function readConsensusProfiles(codes: string[], options: Options = {}) {
  const dir = join(options.dir ?? cacheDir(), 'consensus'),
    now = options.now ?? Date.now();
  const result: Record<string, Profile> = {},
    missing: string[] = [];
  for (const code of codesOf(codes)) {
    const path = join(dir, code + '.json');
    const entry = memory.get(path) ?? (await readJson<Entry | null>(path, null).catch(() => null));
    if (
      entry &&
      entry.until > now &&
      entry.until <= now + ttl &&
      entry.row &&
      (entry.row.SECURITY_CODE === code || !Object.keys(entry.row).length)
    ) {
      memory.set(path, entry);
      result[code] = profile(entry.row);
    } else {
      result[code] = profile();
      missing.push(code);
    }
  }
  for (let i = 0; i < missing.length; i += 30) {
    const batch = missing.slice(i, i + 30);
    try {
      const rows = await query('RPT_WEB_RESPREDICT', batch, '', options);
      await Promise.all(
        batch.map(async (code) => {
          const row = rows.find((r) => r.SECURITY_CODE === code) ?? {},
            entry = { until: now + ttl, row },
            path = join(dir, code + '.json');
          result[code] = profile(row);
          memory.set(path, entry);
          await atomicJson(path, entry, options.signal).catch(() => options.signal?.throwIfAborted());
        }),
      );
    } catch {
      options.signal?.throwIfAborted();
    }
  }
  if (memory.size > 6500)
    for (const key of memory.keys()) {
      memory.delete(key);
      if (memory.size <= 6000) break;
    }
  return result;
}
export async function readPoolFundamentals(
  codes: string[],
  closes: Record<string, number | null>,
  cached?: DividendMap,
  options: Options & { reports?: Record<string, FinancialSnapshot> } = {},
) {
  const [reports, yields, profiles] = await Promise.all([
    options.reports ?? readAvailableFinancialSnapshots(codes, options.signal),
    readDividendYields(codes, closes, cached, { ...options, dir: options.dir ?? cacheDir() }),
    readConsensusProfiles(codes, options),
  ]);
  return Object.fromEntries(
    codesOf(codes).map((code) => [
      code,
      { code, report: reports[code] ?? null, ...profiles[code], dividendYieldPct: yields[code] ?? null },
    ]),
  );
}
export async function readStockFundamentals(
  code: string,
  latestClose: number | null,
  cached?: DividendMap,
  options: Options = {},
) {
  if (!marketCode(code)) throw Error('股票代码无效');
  return (await readPoolFundamentals([code], { [code]: latestClose }, cached, options))[code];
}
