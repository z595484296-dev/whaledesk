import type { FinancialSnapshot, StockInfo, Strategy, WatchlistGroup } from '../types';
import { resolveStrategyPool } from '../engine/realSimulation';
import {
  evaluateRealBoxStock,
  measureRealBox,
  summarizeRealBoxItems,
  type RealBoxScreenItem,
} from '../engine/realBoxScreener';
import { readAvailableFinancialSnapshots, readLatestMarketReports } from '../data/financialPool';
import { readPoolFundamentals, readStockFundamentals } from '../data/fundamentals';
import { awaitingCloseConfirmation, boardFor, cachedStock, shanghaiDay } from '../data/dailyRows';
import { marketCode, readDailySeries } from '../data/quoteFeed';
import {
  cachedGroups,
  getCachedDividendsMap,
  getCachedTickersMap,
  getDailyCacheStatus,
  marketSessions,
  readCachedStock,
  warmDailyCache,
} from './dailyCache';

type Details = Awaited<ReturnType<typeof readStockFundamentals>>;
function enrich(stock: StockInfo, detail: Details | undefined) {
  if (!detail) return stock;
  stock.industry = detail.industry ?? stock.industry;
  stock.concepts = detail.concepts;
  stock.verifiedFundamentals = {
    dividendYieldPct: detail.dividendYieldPct,
    consensusGrowthPct: detail.consensusGrowthPct,
  };
  stock.dividendYield = detail.dividendYieldPct;
  stock.consensusProfitGrowth = detail.consensusGrowthPct;
  return stock;
}
function needsProfiles(strategy: Strategy) {
  const r = strategy.rules,
    off = r.disabledBlocks ?? [];
  return (
    !!r.industries?.length ||
    (r.minDividendYieldPct != null && !off.includes('dividend_yield')) ||
    (r.minConsensusGrowthPct != null && !off.includes('consensus_growth'))
  );
}
function beforeProfiles(s: Strategy): Strategy {
  return {
    ...s,
    rules: {
      ...s.rules,
      industries: [],
      disabledBlocks: [...(s.rules.disabledBlocks ?? []), 'dividend_yield', 'consensus_growth'],
    },
  };
}
function hasReportGate(s: Strategy) {
  const r = s.rules,
    off = r.disabledBlocks ?? [];
  return (
    needsProfiles(s) ||
    (r.excludeLoss && !off.includes('profit_positive')) ||
    (r.minProfitGrowthPct != null && !off.includes('profit_growth')) ||
    (r.minRevenueGrowthPct != null && !off.includes('revenue_growth')) ||
    (r.minRoePct != null && !off.includes('roe'))
  );
}
async function reportsFor(
  codes: string[],
  all: boolean,
  signal?: AbortSignal,
): Promise<Record<string, FinancialSnapshot>> {
  return (all ? readLatestMarketReports(signal) : readAvailableFinancialSnapshots(codes, signal)).catch(() => {
    signal?.throwIfAborted();
    return {};
  });
}
export async function enrichScan(
  stocks: StockInfo[],
  strategies: Strategy[],
  pools: string[][],
  signal?: AbortSignal,
) {
  const reports = {
    ...(await reportsFor(
      stocks.map((s) => s.code),
      strategies.some((s) => s.rules.poolPreset === 'all_a'),
      signal,
    )),
  };
  const byCode = new Map(stocks.map((s) => [s.code, s])),
    prices: Record<string, number | null> = {};
  strategies.forEach((s, i) => {
    if (!needsProfiles(s)) return;
    const pre = beforeProfiles(s);
    for (const code of pools[i]) {
      const stock = byCode.get(code);
      if (!stock) continue;
      const item = evaluateRealBoxStock(pre, stock, reports[code] ?? null);
      if (item.status === 'breakout' || item.status === 'watching') prices[code] = item.latestPrice;
    }
  });
  const refDate =
    stocks.reduce((latest, s) => {
      const d = s.bars.at(-1)?.date ?? '';
      return d > latest ? d : latest;
    }, '') || undefined;
  const details = await readPoolFundamentals(Object.keys(prices), prices, await getCachedDividendsMap(refDate), {
    reports,
    signal,
    refDate,
  });
  for (const stock of stocks)
    if (details[stock.code]) {
      const d = details[stock.code];
      enrich(stock, d);
      if (reports[stock.code]) reports[stock.code] = { ...reports[stock.code], ...metrics(d) };
    }
  return reports;
}
function metrics({ report: _report, ...rest }: Details) {
  return rest;
}
export async function stockDetails(code: string, signal?: AbortSignal) {
  if (!marketCode(code)) throw Error('股票代码无效');
  const series = await readDailySeries(code, 'none', 2, signal).catch(() => null);
  const last = series?.bars.at(-1);
  const cached = last ? null : await readCachedStock(code);
  const status = cached ? await getDailyCacheStatus() : null;
  const b = cached?.bars.at(-1);
  const valid =
    last ??
    (b && b.date === status?.marketTradeDate && !awaitingCloseConfirmation(cached?.dailyProvisionalDate)
      ? b
      : null);
  return {
    ...(await readStockFundamentals(code, valid?.close ?? null, await getCachedDividendsMap(valid?.date), {
      refDate: valid?.date,
      signal,
    })),
    priceDate: valid?.date ?? null,
  };
}
let lastMarketCheck = 0;
function checkTradingDay(status: Awaited<ReturnType<typeof getDailyCacheStatus>>, signal: AbortSignal) {
  if (
    status.running ||
    !status.marketTradeDate ||
    status.marketTradeDate >= shanghaiDay(Date.now()) ||
    Date.now() - lastMarketCheck < 900000
  )
    return;
  lastMarketCheck = Date.now();
  void marketSessions(signal)
    .then((days) => {
      if ((days.at(-1) ?? '') > status.marketTradeDate!) return warmDailyCache({ signal });
    })
    .catch(() => {});
}
export async function screenPool(
  strategy: Strategy,
  watchlists: WatchlistGroup[],
  signal: AbortSignal,
  backgroundSignal = signal,
) {
  if (
    strategy?.kind !== 'box_breakout' ||
    !strategy.rules ||
    !Array.isArray(watchlists) ||
    !Array.isArray(strategy.rules.industries)
  )
    throw Error('策略或自选池格式无效');
  const status = await getDailyCacheStatus(),
    all = strategy.rules.poolPreset === 'all_a';
  checkTradingDay(status, backgroundSignal);
  const selection = await resolveStrategyPool(strategy, watchlists, undefined, signal);
  const codes = [...new Set(selection.codes.filter(marketCode))];
  const prepared: { stock: StockInfo; shape: ReturnType<typeof measureRealBox> }[] = [];
  const missing = new Set(codes);
  const pre = beforeProfiles(strategy);
  const stale = new Set<string>();
  for await (const group of cachedGroups(all ? undefined : codes)) {
    signal.throwIfAborted();
    for (const stock of group) {
      if (all) codes.push(stock.code);
      else if (!missing.delete(stock.code)) continue;
      const shape = measureRealBox(stock, strategy.rules.boxLookbackDays ?? 50);
      stock.bars = stock.bars.slice(-65);
      prepared.push({ stock, shape });
      const unconfirmed = awaitingCloseConfirmation(stock.dailyProvisionalDate);
      if (unconfirmed || stock.bars.at(-1)?.date !== status.marketTradeDate) {
        stale.add(stock.code);
        stock.unavailableReason = unconfirmed ? '最新收盘价待核验' : '日线尚未更新至最新交易日';
        continue;
      }
    }
  }
  const outstanding = [...missing, ...stale];
  const releaseCoversDate =
    all &&
    !status.pendingCloseCount &&
    status.mode === 'parquet' &&
    status.parquetReleaseDate === status.marketTradeDate;
  if ((all && !codes.length) || (outstanding.length && !releaseCoversDate)) {
    if (
      !status.running &&
      (!status.lastWarmAt ||
        Date.now() - Date.parse(status.lastWarmAt) > 60000 ||
        (!all && !status.lastError && missing.size))
    )
      void warmDailyCache({ codes: all ? undefined : outstanding, signal: backgroundSignal }).catch(() => {});
  }
  const reports =
    !prepared.length || (all && !hasReportGate(strategy)) ? {} : await reportsFor(codes, all, signal);
  const priority = prepared.flatMap(({ stock, shape }) => {
    if (stock.unavailableReason) return [];
    const item = evaluateRealBoxStock(pre, stock, reports[stock.code] ?? null, shape);
    return [
      {
        code: stock.code,
        rank: ['breakout', 'watching', 'rejected', 'insufficient'].indexOf(item.status),
        distance: item.status === 'breakout' ? -(item.volumeRatio ?? 0) : (item.distToBreakoutPct ?? Infinity),
        close: item.latestPrice,
      },
    ];
  });
  priority.sort((a, b) => a.rank - b.rank || a.distance - b.distance);
  const selected = all ? priority.filter((p, i) => i < 180 || (needsProfiles(strategy) && p.rank < 2)) : priority;
  const prices = Object.fromEntries(selected.map((p) => [p.code, p.close]));
  const details = await readPoolFundamentals(
    selected.map((p) => p.code),
    prices,
    await getCachedDividendsMap(status.marketTradeDate ?? undefined),
    {
      reports: all && !hasReportGate(strategy) ? undefined : reports,
      signal,
      refDate: status.marketTradeDate ?? undefined,
    },
  );
  const items: RealBoxScreenItem[] = [];
  for (const { stock, shape } of prepared) {
    const d = details[stock.code],
      base = d?.report ?? reports[stock.code];
    items.push(
      evaluateRealBoxStock(
        strategy,
        enrich(stock, d),
        base && d ? { ...base, ...metrics(d) } : (base ?? null),
        shape,
      ),
    );
  }
  if (missing.size) {
    const tickers = await getCachedTickersMap();
    for (const code of missing) {
      const stock = cachedStock({
        code,
        name: tickers[code]?.name ?? code,
        board: boardFor(code),
        isST: tickers[code]?.isST ?? false,
        latestDate: '',
        updatedAt: '',
        provider: 'tencent',
        bars: [],
      });
      stock.unavailableReason = '尚无本地日线，正在补齐';
      items.push(evaluateRealBoxStock(strategy, stock, reports[code] ?? null));
    }
  }
  const summary = summarizeRealBoxItems(strategy, items);
  let others = 0;
  return {
    ...summary,
    items: summary.items.filter((i) => i.status === 'watching' || i.status === 'breakout' || others++ < 120),
    poolMeta: {
      codes,
      asOf: status.marketTradeDate,
      totalMatched: selection.totalMatched,
      total: codes.length,
      available: codes.length - outstanding.length,
      unavailable: outstanding,
      status: await getDailyCacheStatus(),
      reportLabel:
        selection.reportLabel ??
        Object.values(reports).reduce((v, r) => (r.reportLabel > v ? r.reportLabel : v), ''),
    },
  };
}
