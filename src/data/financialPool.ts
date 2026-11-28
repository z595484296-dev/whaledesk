import type { FinancialSnapshot } from '../types';
import { marketCode } from './quoteFeed';

// 固定蓝筹预设独立于按最新报告期查询的绩优池。
export const BLUECHIP_POOL_CODES = [
  '600011', '600886', '600900', '601088', '601398', '600887', '600023', '600660', '000725', '601138',
  '002274', '600309', '600690', '300760', '603195', '000333', '600519', '601318', '600036', '000858',
  '601899', '600030', '002415', '600276', '601668', '600028', '601857', '000651', '600809', '601012',
  '601288','601939','601988','601328','600000','601166','600016','600015','601818','600919',
  '600941','601728','600050','601225','601898','600188','600019','600585','601006','601816',
  '600018','600377','600012','600350','600795','600025','600674','000895','000538','600104',
];

const endpoint = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const columns = 'SECURITY_CODE,SECURITY_NAME_ABBR,REPORTDATE,NOTICE_DATE,PARENT_NETPROFIT,SJLTZ,YSTZ,WEIGHTAVG_ROE';
type Row = Record<string, unknown>;
const snapshots = new Map<string, { until: number; value: FinancialSnapshot }>();
let latestPeriod: { until: number; date: string } | undefined;

export function formatReportLabel(reportDate: string): string {
  const suffix: Record<string, string> = { '03-31': 'Q1', '06-30': 'H1', '09-30': 'Q3', '12-31': '年报' };
  const label = suffix[reportDate.slice(5)];
  return label ? reportDate.slice(0, 4) + label : reportDate;
}

function datePart(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:$|[ T])/.test(value)) return null;
  const day = value.slice(0, 10);
  const stamp = Date.parse(day + 'T00:00:00Z');
  return Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === day ? day : null;
}

function numeric(value: unknown): number | null {
  if (typeof value !== 'number' && !(typeof value === 'string' &&
      /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim()))) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseSnapshot(row: Row): FinancialSnapshot | null {
  const code = row.SECURITY_CODE;
  const reportDate = datePart(row.REPORTDATE);
  if (typeof code !== 'string' || !marketCode(code) || !reportDate) return null;
  return {
    code, name: typeof row.SECURITY_NAME_ABBR === 'string' ? row.SECURITY_NAME_ABBR : '',
    source: 'eastmoney', reportDate, reportLabel: formatReportLabel(reportDate), noticeDate: datePart(row.NOTICE_DATE),
    parentNetProfit: numeric(row.PARENT_NETPROFIT), profitYoyPct: numeric(row.SJLTZ),
    revenueYoyPct: numeric(row.YSTZ), roePct: numeric(row.WEIGHTAVG_ROE),
  };
}

async function fetchPage(params: Record<string, string>, page: number, signal?: AbortSignal) {
  const query = new URLSearchParams({ reportName: 'RPT_LICO_FN_CPD', columns, ...params, pageNumber: String(page) });
  const res = await fetch(endpoint + '?' + query, { signal: signal ? AbortSignal.any([signal,AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000) });
  if (!res.ok) throw Error('东方财富财报请求失败（HTTP ' + res.status + '）');
  const body = await res.json();
  const rows: unknown = body?.result?.data;
  if (body?.success === false || (body?.code != null && body.code !== 0) || !Array.isArray(rows) ||
      rows.some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
    throw Error('东方财富财报响应无效');
  }
  const pages = body.result.pages ?? Math.ceil((body.result.count ?? rows.length) / Number(params.pageSize));
  const emptyResult = page === 1 && pages <= 1 && (body.result.count ?? 0) === 0;
  if (!Number.isSafeInteger(pages) || pages < 0 || (!rows.length && !emptyResult)) {
    throw Error('东方财富财报分页无效');
  }
  return { rows: rows as Row[], pages };
}

function keepLatest(found: Map<string, FinancialSnapshot>, next: FinancialSnapshot) {
  const prior = found.get(next.code);
  if (!prior || next.reportDate > prior.reportDate ||
      (next.reportDate === prior.reportDate && (next.noticeDate ?? '') > (prior.noticeDate ?? ''))) {
    found.set(next.code, next);
  }
}

export async function readFinancialSnapshots(codes: string[],signal?:AbortSignal): Promise<Record<string, FinancialSnapshot>> {
  const found = new Map<string, FinancialSnapshot>();
  const missing: string[] = [];
  for (const code of new Set(codes.filter(c => typeof c === 'string').map(c => c.trim()).filter(marketCode))) {
    const cached = snapshots.get(code);
    if (cached && cached.until > Date.now()) found.set(code, cached.value);
    else missing.push(code);
  }
  for (let start = 0; start < missing.length; start += 30) {
    const batch = new Set(missing.slice(start, start + 30));
    const received = new Map<string, FinancialSnapshot>();
    const params = {
      filter: '(SECURITY_CODE in (' + [...batch].map(code => '"' + code + '"').join(',') + '))',
      sortColumns: 'REPORTDATE,NOTICE_DATE', sortTypes: '-1,-1', pageSize: '200',
    };
    // 若首屏都是活跃公司的多期报告，继续翻页查找披露较晚或较早停牌的公司。
    for (let page = 1; ; page++) {
      const { rows, pages } = await fetchPage(params, page,signal);
      for (const row of rows) {
        const next = parseSnapshot(row);
        if (next && batch.has(next.code)) keepLatest(received, next);
      }
      if (received.size === batch.size || page >= pages) break;
    }
    for (const [code, value] of received) {
      snapshots.set(code, { until: Date.now() + 5 * 60_000, value });
      found.set(code, value);
    }
  }
  return Object.fromEntries(found);
}

async function latestReportDate(signal?: AbortSignal) {
  if (latestPeriod && latestPeriod.until > Date.now()) return latestPeriod.date;
  const { rows } = await fetchPage({ columns: 'REPORTDATE', sortColumns: 'REPORTDATE', sortTypes: '-1', pageSize: '1' }, 1, signal);
  const date = datePart(rows[0]?.REPORTDATE);
  if (!date) throw Error('东方财富未返回有效的最新报告期');
  latestPeriod = { until: Date.now() + 10 * 60_000, date };
  return date;
}

interface QualityPoolOptions {
  signal?: AbortSignal;
  limit?: number;
  excludeLoss?: boolean;
  minProfitGrowthPct?: number | null;
  minRevenueGrowthPct?: number | null;
  minRoePct?: number | null;
}

export async function readQualityStockPool(options: QualityPoolOptions = {}) {
  const requestedLimit = options.limit ?? 36;
  if (!Number.isFinite(requestedLimit)) throw Error('候选池数量无效');
  const limit = Math.min(500, Math.max(1, Math.trunc(requestedLimit)));
  const thresholds = [
    ['SJLTZ', 'profitYoyPct', options.minProfitGrowthPct],
    ['YSTZ', 'revenueYoyPct', options.minRevenueGrowthPct],
    ['WEIGHTAVG_ROE', 'roePct', options.minRoePct],
  ] as const;
  const filters = ['(PARENT_NETPROFIT>=300000000)'];
  if (options.excludeLoss !== false) filters.push('(PARENT_NETPROFIT>0)');
  for (const [column, , min] of thresholds) {
    if (min == null) continue;
    if (!Number.isFinite(min)) throw Error('业绩筛选门槛无效');
    filters.push('(' + column + '>=' + min + ')');
  }
  const reportDate = await latestReportDate(options.signal);
  const params = {
    filter: "(REPORTDATE='" + reportDate + "')" + filters.join(''),
    sortColumns: 'PARENT_NETPROFIT,SECURITY_CODE', sortTypes: '-1,1', pageSize: '500',
  };
  // 上游总行数可能含北交所或重复公告，按本地沪深代码口径统计实际匹配家数。
  const found = new Map<string, FinancialSnapshot>();
  for (let page = 1; ; page++) {
    const { rows, pages } = await fetchPage(params, page, options.signal);
    for (const row of rows) {
      const next = parseSnapshot(row);
      if (next?.reportDate === reportDate) keepLatest(found, next);
    }
    if (page >= pages) break;
  }
  const matched = [...found.values()].filter(s =>
    s.parentNetProfit !== null && s.parentNetProfit >= 300_000_000 &&
    thresholds.every(([, field, min]) => min == null || (s[field] !== null && s[field] >= min)),
  ).sort((a, b) => b.parentNetProfit! - a.parentNetProfit! || a.code.localeCompare(b.code));
  const top = matched.slice(0, limit);
  for(const row of top) snapshots.set(row.code,{until:Date.now()+300000,value:row});
  return {
    reportDate, reportLabel: formatReportLabel(reportDate), totalMatched: matched.length,
    codes: top.map(s => s.code), financials: Object.fromEntries(top.map(s => [s.code, s] as const)),
  };
}

let periodReports: {date:string;until:number;reports:Record<string,FinancialSnapshot>}|undefined;
export async function readLatestMarketReports(signal?:AbortSignal) {
  const date=await latestReportDate(signal);
  if(periodReports?.date===date && periodReports.until>Date.now()) return periodReports.reports;
  const found=new Map<string,FinancialSnapshot>();
  for(let page=1;;page++) {
    const {rows,pages}=await fetchPage({filter:"(REPORTDATE='"+date+"')",sortColumns:'SECURITY_CODE,NOTICE_DATE',sortTypes:'1,-1',pageSize:'500'},page,signal);
    for(const row of rows) {const s=parseSnapshot(row);if(s?.reportDate===date) keepLatest(found,s);}
    if(page>=pages) break;
  }
  const reports=Object.fromEntries(found);
  periodReports={date,until:Date.now()+300000,reports};
  return reports;
}

export async function readAvailableFinancialSnapshots(codes:string[],signal?:AbortSignal) {
  const reports:Record<string,FinancialSnapshot>={};
  let next=0;
  async function worker() {
    while(next<codes.length) {
      signal?.throwIfAborted();
      const batch=codes.slice(next,next+30);next+=30;
      try {Object.assign(reports,await readFinancialSnapshots(batch,signal));}
      catch {signal?.throwIfAborted();}
    }
  }
  await Promise.all(Array.from({length:Math.min(3,Math.ceil(codes.length/30))},worker));
  return reports;
}
