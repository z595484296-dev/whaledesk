import { DailyCacheControl } from './DailyCacheControl';
import { PulsingValue } from '../utils/useValuePulse';
import React, { useEffect, useMemo, useState } from 'react';
import {priceBacktestOmissions} from '../engine/backtestRequest';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Filter,
  GripVertical,
  Lock,
  Pause,
  Play,
  Plus,
  Sparkles,
} from 'lucide-react';
import { ALL_INDUSTRIES } from '../data/aSharesData';
import { BLUECHIP_POOL_CODES, readFinancialSnapshots, readQualityStockPool } from '../data/financialPool';
import { marketCode } from '../data/quoteFeed';
import { describeBlocks, parsePoolCodes } from './StrategyBlocksEditor';
import { clientFrame } from '../data/useQuoteFeed';
import { FORMULA_VERSION } from '../engine/dailyFormula';
import { screenRealBoxStocks, type RealBoxScreenItem, type RealBoxScreenSummary, type RealBoxStatus } from '../engine/realBoxScreener';
import {
  evaluateLedger, realMarkPrice,
} from '../engine/strategyEngine';
import { useWorkbench } from '../store/useWorkbenchStore';
import type {
  AppSettings,
  BacktestRangeKey,
  DashboardWidgetId,
  FinancialSnapshot,
  StrategyBlockKey,
  StrategyPoolPreset,
  StrategyRules,
  ScanFrequency,
  StockInfo,
  Strategy,
} from '../types';
import { formatPct, formatPrice, getDirectionTextClass } from '../utils/format';
import { EquityChart } from './EquityChart';
import { MiniBoxCard } from './MiniBoxCard';

type StrategySubTab = 'dashboard' | 'card' | 'screen' | 'backtest';
const selectedTab = 'border-(--wd-ink) font-semibold text-(--wd-ink)';
const idleTab = 'border-transparent text-(--wd-muted) hover:text-(--wd-ink)';

const statusLabels = { breakout: '已突破', watching: '低位蓄势', rejected: '未满足', insufficient: '数据不足' };
type BoxFilter = 'all' | RealBoxStatus;
const filterOptions: BoxFilter[] = ['all', 'breakout', 'watching', 'rejected', 'insufficient'];
type Financials = Record<string, FinancialSnapshot>;
type QualityPool = Awaited<ReturnType<typeof readQualityStockPool>>;
const poolNames: Record<StrategyPoolPreset, string> = {
  all_a:'全 A 本地库', quality_a:'全 A 绩优大池', bluechip:'红利蓝筹 60', watchlist: '我的自选池', custom: '自定义代码池',
};
type PoolSnapshot = {
  stocks: StockInfo[]; financials: Financials; codes: string[]; unavailable: string[];
  summary?:RealBoxScreenSummary; available?:number; asOf?:string; cacheMode?:string;
  financialsLoaded: boolean; reportLabel?: string; totalMatched?: number; error?: string;
};
const emptyPool: PoolSnapshot = { stocks: [], financials: {}, codes: [], unavailable: [], financialsLoaded: false };
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function isFinancials(value: unknown): value is Financials {
  return isObject(value) && Object.entries(value).every(([code, row]) =>
    marketCode(code) && isObject(row) && row.code === code && row.source === 'eastmoney' &&
    typeof row.reportDate === 'string' && typeof row.reportLabel === 'string' && !!row.reportLabel &&
    ['parentNetProfit', 'profitYoyPct', 'revenueYoyPct', 'roePct'].every(k => row[k] === null || Number.isFinite(row[k])));
}
function isQualityPool(value: unknown): value is QualityPool {
  if (!isObject(value) || !isFinancials(value.financials) || !Array.isArray(value.codes)) return false;
  const financials = value.financials;
  return typeof value.reportLabel === 'string' && !!value.reportLabel && typeof value.reportDate === 'string' &&
    typeof value.totalMatched === 'number' && Number.isSafeInteger(value.totalMatched) && value.totalMatched >= 0 &&
    value.codes.length === Math.min(240, value.totalMatched) && new Set(value.codes).size === value.codes.length &&
    value.codes.every(code => typeof code === 'string' && marketCode(code) && financials[code]?.reportDate === value.reportDate);
}

// 独立预览通常回送 HTML 首页或 404；Host 返回的数据源故障则如实提示。
async function readPoolApi<T>(url: string, valid: (v: unknown) => v is T, direct: () => Promise<T>, signal: AbortSignal) {
  let response: Response;
  try { response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) }); }
  catch (error) { if (signal.aborted) throw error; return direct(); }
  if (response.status === 404 || !response.headers.get('content-type')?.includes('json')) return direct();
  if (!response.ok) throw Error('东方财富数据请求失败（HTTP ' + response.status + '）');
  let body: unknown;
  try { body = await response.json(); }
  catch (error) { if (signal.aborted) throw error; return direct(); }
  if (!valid(body)) throw Error('数据源响应无效');
  return body;
}

// 旧日 K 请求无法取消。仅串接行情批次，避免切池时叠加超过四路在途请求。
let pendingQuotes: Promise<void> = Promise.resolve();
function useRealBoxPool(preset: StrategyPoolPreset | undefined, rules: StrategyRules | undefined,
  watchCodes: string[], refresh: number, preview: boolean, hosted?:Strategy) {
  const codeKey = (preset === 'bluechip' ? [...BLUECHIP_POOL_CODES, ...(!rules?.poolPreset?rules?.customPoolCodes??[]:[])] : preset === 'watchlist' ? watchCodes :
    preset === 'custom' ? rules?.customPoolCodes ?? [] : []).join(',');
  const quality = preset === 'quality_a' ? rules : undefined;
  const off = quality?.disabledBlocks ?? [];
  const excludeLoss = !!quality?.excludeLoss && !off.includes('profit_positive');
  const minProfitGrowthPct = off.includes('profit_growth') ? null : quality?.minProfitGrowthPct ?? null;
  const minRevenueGrowthPct = off.includes('revenue_growth') ? null : quality?.minRevenueGrowthPct ?? null;
  const minRoePct = off.includes('roe') ? null : quality?.minRoePct ?? null;
  const request = useMemo(() => ({
    preset, codes: parsePoolCodes(codeKey), refresh, hosted,
    options: { limit: 240, excludeLoss, minProfitGrowthPct, minRevenueGrowthPct, minRoePct },
  }), [preset, codeKey, refresh, hosted, excludeLoss, minProfitGrowthPct, minRevenueGrowthPct, minRoePct]);
  const [snapshot, setSnapshot] = useState<{ request: typeof request; data: PoolSnapshot; loading: boolean }>();
  useEffect(() => {
    if (!request.preset) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout>;
    let initial = true;
    async function load() {
      if (signal.aborted) return;
      if (document.visibilityState === 'hidden') { timer = setTimeout(load, 60_000); return; }
      const data: PoolSnapshot = { ...emptyPool, codes: request.codes, stocks: [], unavailable: [], financials: {} };
      setSnapshot(prev => prev?.request === request ? { ...prev, loading: true } : prev);
      try {
        if(request.hosted) {
          const res=await fetch('/whaledesk-api/pool/screen-box',{method:'POST',headers:{'Content-Type':'application/json'},
            body:JSON.stringify({strategy:request.hosted,watchlists:[{kind:'manual',stockCodes:request.codes}]}),signal});
          if(res.status!==404 && res.headers.get('content-type')?.includes('json')) {
            if(!res.ok) throw Error('本地选股请求失败');
            const summary=await res.json();
            if(!Array.isArray(summary.items) || !summary.counts || !summary.funnel || !Array.isArray(summary.poolMeta?.codes)) throw Error('本地筛选结果无效');
            const meta=summary.poolMeta;
            Object.assign(data,{summary,stocks:summary.items.map((i:RealBoxScreenItem)=>i.stock),financialsLoaded:true,
              financials:Object.fromEntries(summary.items.filter((i:RealBoxScreenItem)=>i.financial).map((i:RealBoxScreenItem)=>[i.stockCode,i.financial])),
              codes:meta.codes,totalMatched:meta.totalMatched,available:meta.available,asOf:meta.asOf,cacheMode:meta.status?.mode,unavailable:meta.unavailable,reportLabel:meta.reportLabel});
            if(!signal.aborted) {setSnapshot({request,data,loading:false});timer=setTimeout(load,meta.status?.running||meta.asOf!==meta.status?.marketTradeDate?4000:60000);}
            return;
          }
        }
        if(request.preset==='all_a') throw Error('全 A 本地库在鲸盘宿主中启用');
        if (request.preset === 'quality_a') {
          const options = request.options;
          const query = new URLSearchParams({ limit: String(options.limit), excludeLoss: String(options.excludeLoss) });
          for (const [param, value] of [['minProfitGrowth', options.minProfitGrowthPct],
            ['minRevenueGrowth', options.minRevenueGrowthPct], ['minRoe', options.minRoePct]] as const) {
            if (value !== null) query.set(param, String(value));
          }
          const result = await readPoolApi('/whaledesk-api/pool/quality?' + query, isQualityPool,
            () => readQualityStockPool(options), signal);
          Object.assign(data, result);
          data.financialsLoaded = true;
        }
        if (signal.aborted) return;
        // 首次加载分批发布，定时刷新则保留完整旧快照，直到新的一批就绪。
        let reportsSettled = request.preset === 'quality_a';
        function publishProgress() {
          if (!initial || signal.aborted || !reportsSettled) return;
          setSnapshot({ request, loading: true, data: { ...data, stocks: [...data.stocks], unavailable: [...data.unavailable] } });
        }
        async function readReports() {
          if (request.preset === 'quality_a') { publishProgress(); return; }
          let offset = 0;
          async function readBatches() {
            while (!signal.aborted && offset < data.codes.length) {
              const batch = data.codes.slice(offset, offset + 30);
              offset += 30;
              try {
                const reports = await readPoolApi('/whaledesk-api/financials?codes=' + batch.join(','), isFinancials,
                  () => readFinancialSnapshots(batch), signal);
                data.financials = { ...data.financials, ...reports };
                data.financialsLoaded = true;
              } catch { data.error = '部分或全部东方财富财报暂不可用'; }
            }
          }
          await Promise.all(Array.from({ length: Math.min(4, Math.ceil(data.codes.length / 30)) }, readBatches));
          reportsSettled = true;
          publishProgress();
        }
        let index = 0;
        async function worker() {
          while (!signal.aborted && index < data.codes.length) {
            const code = data.codes[index++];
            try {
              const frame = await clientFrame(code, 'none', 'day');
              if (frame.source === 'tencent' && frame.stock.code === code) data.stocks.push(frame.stock);
              else data.unavailable.push(code);
            } catch { data.unavailable.push(code); }
            if ((data.stocks.length + data.unavailable.length) % 4 === 0) publishProgress();
          }
        }
        const quotes = pendingQuotes.then(async () => { await Promise.all(Array.from({ length: 4 }, worker)); });
        pendingQuotes = quotes.catch(() => {});
        await Promise.all([quotes, readReports()]);
        data.stocks.sort((a, b) => a.code.localeCompare(b.code));
      } catch (error) {
        data.error = '候选池加载失败' + (error instanceof Error ? ' · ' + error.message : '');
      }
      if (signal.aborted) return;
      initial = false;
      setSnapshot({ request, data, loading: false });
      timer = setTimeout(load, 60_000);
    }
    // 合并连续调参产生的绩优池查询，已载入样本仍在本地同步筛选。
    timer = setTimeout(load, request.hosted || request.preset === 'quality_a' ? 180 : 0);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [request]);
  if (snapshot?.request === request) return { ...snapshot.data, loading: snapshot.loading, provisional: false };
  if (preview && !hosted && preset === 'quality_a' && snapshot?.request.preset === preset && !snapshot.data.error) {
    return { ...snapshot.data, loading: true, provisional: true };
  }
  return { ...emptyPool, codes: request.codes, loading: !!preset, provisional: false };
}

/**
 * 策略工坊：以形态小图网格、组合净值曲线与 1px 核心指标网格为中心，砍掉所有冗余说明小字与厚重套框
 */
export const StrategyView: React.FC = () => {
  const {
    strategies,
    activeStrategyId,
    setActiveStrategyId,
    strategySubTab,
    setStrategySubTab,
    updateStrategyRules,
    setStrategyStatus,
    reorderStrategyWidgets,
    backtestRangeByStrategy,
    backtestResults,
    previousBacktestResults,
    backtestRunStatus,
    selectedStockCode,
    runBacktestForStrategy,
    ledgers,
    ledgerQuotes,
    settings,
    watchlists,
    setAdjustMode,
    setPeriod,
    selectStock,
    addAnnotationsForStock,
    createWatchlistGroup,
    sendChatMessage,
    focusChatWithTemplate,
    isHarnessEmbedded,
    isAgentThinking,
    toggleRealFollowOnPosition,
  } = useWorkbench();

  const [confirmingArchiveId, setConfirmingArchiveId] = useState<string | null>(null);
  const [dragWidgetIdx, setDragWidgetIdx] = useState<number | null>(null);
  const [backtestSymbols, setBacktestSymbols] = useState<Record<string, { value: string; total?: number }>>({});
  const [chosenRanges,setChosenRanges]=useState<Record<string,BacktestRangeKey>>({});
  const [wallLimit,setWallLimit]=useState(60);
  useEffect(()=>setWallLimit(60),[activeStrategyId,strategies.find(s=>s.id===activeStrategyId)?.version]);
  const [refresh, setRefresh] = useState(0);
  const strategy = strategies.find(s => s.id === activeStrategyId) ?? strategies[0];
  const [draft, setDraft] = useState<{ id: string; version: number; rules: StrategyRules }>();
  const editingBox = strategy?.kind === 'box_breakout' && strategySubTab === 'card';
  const draftRules = strategy && strategy.status !== 'archived' && draft?.id === strategy.id && draft.version === strategy.version
    ? draft.rules : strategy?.rules;
  const draftStrategy = useMemo(() => strategy && draftRules ? { ...strategy, rules: draftRules } : strategy, [strategy, draftRules]);
  const effectiveStrategy = editingBox ? draftStrategy : strategy;
  const effectiveRules = effectiveStrategy?.rules;
  const preset = effectiveRules?.poolPreset ?? 'bluechip';
  const isBoxView = strategy?.kind === 'box_breakout';
  const manualWatchCodes = useMemo(() => {
    const manual = watchlists.filter((g) => g.kind === 'manual').flatMap((g) => g.stockCodes);
    return manual;
  }, [watchlists]);
  const pool = useRealBoxPool(isBoxView ? preset : undefined, effectiveRules, manualWatchCodes, refresh, editingBox,isHarnessEmbedded?effectiveStrategy:undefined);
  const hasFinancialGate = effectiveRules && describeBlocks(effectiveRules).some(b => isFinancialBlock(b.key) && b.state === '启用中');
  const financials = pool.financialsLoaded || hasFinancialGate ? pool.financials : undefined;
  const real = useMemo(() => isBoxView ? pool.summary??screenRealBoxStocks(effectiveStrategy, pool.stocks, financials) : null,
    [isBoxView, effectiveStrategy, pool.stocks, pool.summary, financials]);
  const reportLabel = useMemo(() => pool.reportLabel ?? Object.values(pool.financials).reduce<FinancialSnapshot | undefined>(
    (latest, row) => !latest || row.reportDate > latest.reportDate ? row : latest, undefined)?.reportLabel,
    [pool.reportLabel, pool.financials]);
  if (strategies.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-xs text-slate-500">
        暂无策略，可直接在下方输入框用大白话新建
      </div>
    );
  }

  const ledger = ledgers[strategy.id];
  const ledgerStats = ledger
    ? evaluateLedger(ledger, ledgerQuotes, { strictReal: true })
    : {
        marketValue: 0,
        totalValue: strategy.rules.initialCapital,
        totalPnl: 0,
        returnPct: 0,
        closedTrades: 0,
        winRatePct: 0,
        maxDrawdownPct: 0,
      };

  const realHits = real?.items.filter(item => item.status === 'breakout' || item.status === 'watching') ?? [];
  const activeRangeKey=chosenRanges[strategy.id]??backtestRangeByStrategy[strategy.id]??'1y';
  const lastResult=backtestResults[strategy.id];
  const symbolDraft = backtestSymbols[strategy.id];
  const symbols=symbolDraft?.value??lastResult?.marketData?.coverage.map(s=>s.code).join('，')??selectedStockCode;
  const codes=[...new Set(symbols.split(/[\s,，、;；]+/).filter(Boolean))].sort();
  const runnable=strategy.kind==='box_breakout';
  const validCodes=codes.length>0&&codes.length<=12&&codes.every(c=>/^\d{6}$/.test(c));
  const watchCodes = [...new Set(watchlists.flatMap(group => group.stockCodes))];
  const setSymbols = (value: string, total?: number) => setBacktestSymbols(prev => ({ ...prev, [strategy.id]: { value, total } }));
  const fillSymbols = (candidates: string[]) => {
    setSymbols(candidates.slice(0, 12).join('，'), candidates.length);
  };
  const omissions=priceBacktestOmissions(strategy.rules);
  const btRun=backtestRunStatus[strategy.id];
  function runCurrentBacktest() {
    if (runnable && validCodes && !btRun?.loading) {
      void runBacktestForStrategy(strategy.id, activeRangeKey, codes, omissions.length > 0);
    }
  }
  const btResult=runnable && lastResult?.strategyVersion===strategy.version&&lastResult.rangeKey===activeRangeKey&&lastResult.marketData?.fees===settings.enableFees&&lastResult.marketData.coverage.map(s=>s.code).join(',')===codes.join(',')?lastResult:undefined;
  const prevBtResult=previousBacktestResults[strategy.id];

  const moveWidget = (fromIdx: number, toIdx: number) => {
    if (toIdx < 0 || toIdx >= strategy.dashboardWidgets.length || fromIdx === toIdx) return;
    const next = [...strategy.dashboardWidgets];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    reorderStrategyWidgets(strategy.id, next);
  };

  const openRealStock = (item: RealBoxScreenItem) => {
    const { stockCode, boxDays, boxStart, boxEnd, boxUpper, boxLower } = item;
    if (boxStart && boxEnd && boxUpper !== null && boxLower !== null) {
      addAnnotationsForStock(stockCode, [{
        id: `real-box-${stockCode}-${boxDays}`, stockCode, kind: 'box', source: 'ai',
        label: `${boxDays}日箱体 · 不复权`, startDate: boxStart, endDate: boxEnd, upperPrice: boxUpper,
        lowerPrice: boxLower, amplitudePct: item.boxAmplitudePct ?? undefined, createdAt: new Date().toISOString(),
      }]);
    }
    setAdjustMode('none');
    setPeriod('day');
    selectStock(stockCode, { switchToMarket: true });
  };

  const openStockWithEvidence = (code: string) => {
    const item = real?.items.find(row => row.stockCode === code);
    if (item) openRealStock(item);
    else selectStock(code, { switchToMarket: true });
  };

  const qualityScope = pool.totalMatched !== undefined
    ? `${reportLabel} 全A符合 ${pool.totalMatched} 只，取净利前 ${pool.codes.length} 只` : '';
  const missingReports = pool.loading || pool.summary ? 0 : pool.codes.filter(code => !pool.financials[code]).length;
  const poolNote = [
    pool.provisional ? '正在按新门槛更新绩优池，当前预览使用上次载入的样本' : qualityScope,
    pool.summary && pool.asOf ? (pool.cacheMode==='parquet'?'官方全 A 库':'多源 HTTP 缓存')+' · 行情截至 '+pool.asOf : '',
    pool.error,
    pool.loading && pool.codes.length ? `当前行情覆盖 ${pool.available??pool.stocks.length}/${pool.codes.length} 只` : '',
    pool.unavailable.length ? `${pool.unavailable.length} 只行情暂不可用` : '',
    missingReports ? `${missingReports} 只缺少财报` : '',
    !pool.loading && !pool.codes.length && !pool.error ? (preset === 'custom' ? '请输入自定义股票代码' :
      preset === 'watchlist' ? '自选池中暂无沪深股票' : preset==='all_a'?'本地库尚无日线，可启动增量更新':'当前门槛下暂无股票') : '',
  ].filter(Boolean).join(' · ');
  const awaitingSample = !pool.stocks.length && (pool.loading || !!pool.error || pool.unavailable.length > 0);
  const emptySampleText = pool.loading ? '正在读取候选池行情与财报…' :
    !pool.stocks.length ? poolNote || '暂无可用的腾讯日 K，可刷新行情重试。' : '';
  const askAiOptimize = (prompt: string) => {
    const steps = real?.funnel.map(s => `${s.label}：剩余 ${s.remaining}，淘汰 ${s.eliminated}，缺数 ${s.insufficient}`);
    return sendChatMessage([
      `我的调整要求：${prompt}`,
      `策略「${strategy.name}」 ID=${strategy.id}，已保存 v${strategy.version}。`,
      `已保存规则：${JSON.stringify(strategy.rules)}`,
      `当前草稿规则：${JSON.stringify(draftStrategy.rules)}`,
      `草稿全部积木：${JSON.stringify(describeBlocks(draftStrategy.rules))}`,
      `候选池：${poolNames[preset]}；行情覆盖 ${pool.available??pool.stocks.length}/${pool.codes.length} 只，最新财报期 ${reportLabel ?? '--'}。${poolNote}`,
      awaitingSample || !steps ? '草稿筛选漏斗：暂无可用行情样本。' : `草稿筛选漏斗${pool.loading ? '（更新中，仅代表已载入样本）' : ''}：${steps.join(' → ')}`,
      awaitingSample || !real ? '当前命中数待取得样本后计算。' : `预计命中：突破 ${real.counts.breakout}，蓄势 ${real.counts.watching}。`,
      '请结合我的原话和漏斗卡点，调用 whaledesk_propose_mutation，kind 选 update_strategy_rules。以已保存规则为基准，在 patchRules 中包含要保留的草稿改动，列明积木变更，提交卡片供我确认后生效。',
    ].join('\n'));
  };
  const poolHeader = (title: string) => real && (
    <div className="space-y-1 border-b border-(--wd-border) bg-(--wd-panel) px-4 py-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <strong>{title}</strong>
          <span>{poolNames[preset]} · 东方财富最新财报 {reportLabel ?? '--'} · 未复权日 K {pool.available??pool.stocks.length}/{pool.codes.length} 只 · 不复权 {FORMULA_VERSION}</span>
          {!awaitingSample && <span>突破 {real.counts.breakout} · 蓄势 {real.counts.watching}</span>}
          {pool.loading && <span className="text-(--wd-muted)">加载中…</span>}
        </div>
        <button type="button" disabled={pool.loading} onClick={() => setRefresh(n => n + 1)}
          className="wd-action">{pool.error ? '重试' : '刷新行情'}</button>
      </div>
      {isHarnessEmbedded && <DailyCacheControl compact onComplete={()=>setRefresh(n=>n+1)} />}
      {poolNote && <p className="text-[11px] text-(--wd-muted)">{poolNote}</p>}
      {!awaitingSample && <FunnelStrip funnel={real.funnel} />}
    </div>
  );

  const renderWidget = (widgetId: DashboardWidgetId, index: number, total: number) => {
    const orderControls = (
      <div className="flex items-center gap-0.5 text-slate-500">
        <span title="拖拽排序" className="cursor-grab p-1 hover:text-slate-300">
          <GripVertical className="h-3.5 w-3.5" />
        </span>
        <button
          type="button"
          disabled={index === 0}
          onClick={() => moveWidget(index, index - 1)}
          title="上移"
          className="wd-pressable rounded p-1 hover:text-slate-200 disabled:opacity-25"
        >
          <ArrowUp className="h-3 w-3" />
        </button>
        <button
          type="button"
          disabled={index === total - 1}
          onClick={() => moveWidget(index, index + 1)}
          title="下移"
          className="wd-pressable rounded p-1 hover:text-slate-200 disabled:opacity-25"
        >
          <ArrowDown className="h-3 w-3" />
        </button>
      </div>
    );

    const wrapDraggable = (content: React.ReactNode) => (
      <div
        key={widgetId}
        draggable
        onDragStart={() => setDragWidgetIdx(index)}
        onDragOver={(e) => e.preventDefault()}
        onDrop={() => {
          if (dragWidgetIdx !== null) moveWidget(dragWidgetIdx, index);
          setDragWidgetIdx(null);
        }}
        onDragEnd={() => setDragWidgetIdx(null)}
        className="border-b border-slate-800/60 bg-[#0e1624]"
      >
        {content}
      </div>
    );

    if (widgetId === 'box_mini_wall') {
      return wrapDraggable(
        <>
          <div className="flex items-center justify-between border-b border-(--wd-border) px-4 py-2 text-xs">
            <strong>观察池缩略 K 线墙</strong>{orderControls}
          </div>
          {realHits.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-slate-500">
              {emptySampleText ||
                `当前候选池 ${pool.stocks.length} 只真实股票暂无同时满足全部条件的标的（可切换「选股」查看每只标的未通过哪一项，或在「规则」微调回撤/振幅门槛）。`}
            </div>
          ) : (
            <div className="wd-hairline-grid-wrap">
              <div className="grid grid-cols-1 wd-hairline-grid md:grid-cols-2 xl:grid-cols-3">
                {realHits.slice(0,wallLimit).map((hit) => {
                  if (hit.boxUpper === null || hit.boxLower === null || hit.distToBreakoutPct === null) return (
                    <button type="button" key={hit.stockCode} onClick={() => openRealStock(hit)} className="p-3 text-left text-xs">
                      <strong>{hit.stockName}</strong> {hit.stockCode} · {statusLabels[hit.status]}
                      <span className="my-1 block text-(--wd-muted)">箱体区间数据不足</span>
                      <FinancialChecks item={hit} />
                    </button>
                  );
                  return (
                    <div key={hit.stockCode} title={hit.summaryReason}>
                      <div className="relative [&>button]:w-full [&>button>div:last-child>span:last-child]:invisible">
                        <MiniBoxCard
                          stock={hit.stock}
                          isBreakout={hit.status === 'breakout'}
                          boxUpper={hit.boxUpper}
                          boxLower={hit.boxLower}
                          boxDays={hit.boxDays}
                          distToBreakoutPct={hit.distToBreakoutPct}
                          latestPrice={hit.latestPrice}
                          changePct={hit.changePct}
                          colorScheme={settings.colorScheme}
                          onOpenStock={() => openRealStock(hit)}
                        />
                        <span className="pointer-events-none absolute bottom-3 right-3 bg-[var(--wd-panel)] pl-1 text-[11px] text-[var(--wd-body)]">
                          {hit.financial && <span className="mr-2 text-(--wd-muted)">{hit.financial.reportLabel}</span>}{statusLabels[hit.status]}
                        </span>
                      </div>
                      <FinancialChecks item={hit} />
                    </div>
                  );
                })}
              </div>
              {realHits.length>wallLimit && <button type="button" className="wd-action m-2" onClick={()=>setWallLimit(n=>n+60)}>展开更多</button>}
            </div>
          )}
        </>,
      );
    }

    if (widgetId === 'breakout_radar') {
      const radarHits = realHits.filter(
        (hit) => hit.status === 'breakout' || (hit.distToBreakoutPct !== null && hit.distToBreakoutPct <= 3),
      );
      return wrapDraggable(
        <>
          <div className="flex items-center justify-between border-b border-slate-800/50 px-4 py-2">
            <span className="text-xs font-semibold text-slate-100">临界突破雷达（已突破 / 距上沿 ≤3%）</span>
            {orderControls}
          </div>
          {radarHits.length === 0 ? (
            <div className="py-5 text-center text-xs text-slate-500">
              {emptySampleText || '当前候选池暂无已突破或距上沿 3% 以内的临界标的'}
            </div>
          ) : (
            <div className="divide-y divide-slate-800/50">
              {radarHits.slice(0, 5).map((hit) => (
                <button type="button"
                  key={hit.stockCode}
                  onClick={() => openRealStock(hit)}
                  className="flex w-full items-center justify-between px-4 py-2.5 text-left text-xs hover:bg-[var(--wd-hover)]"
                >
                  <div className="min-w-0 pr-3">
                    <span className="font-semibold text-slate-100">{hit.stockName}</span>
                    <span className="ml-2 text-slate-500">{[hit.stockCode, hit.industry?.trim(), hit.financial?.reportLabel].filter(Boolean).join(' · ')}</span>
                    <div className="mt-0.5 text-[11px] text-slate-400">{hit.summaryReason}</div>
                    <FinancialChecks item={hit} />
                  </div>
                  <div className="shrink-0 text-right tabular-nums">
                    <div className="font-medium text-amber-300">量比 {formatPrice(hit.volumeRatio)}</div>
                    <div className={getDirectionTextClass(hit.changePct, settings.colorScheme)}>
                      {formatPrice(hit.latestPrice)} ({formatPct(hit.changePct)})
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </>,
      );
    }

    if (widgetId === 'box_positions') {
      const positions = ledger?.positions ?? [];
      return wrapDraggable(
        <>
          <div className="flex items-center justify-between border-b border-slate-800/50 px-4 py-2">
            <span className="text-xs font-semibold text-slate-100">策略持仓与止损安全垫</span>
            {orderControls}
          </div>
          {positions.length === 0 ? (
            <div className="py-5 text-center text-xs text-slate-500">暂无模拟持仓</div>
          ) : (
            <div className="divide-y divide-slate-800/50">
              {positions.map((pos) => {
                const curP = realMarkPrice(pos.stockCode, ledgerQuotes) ?? NaN;
                const pnlPct = ((curP - pos.buyPrice) / pos.buyPrice) * 100;
                const stopCushion = ((curP - pos.stopLossPrice) / Math.max(0.01, curP)) * 100;
                const cushionClass = stopCushion <= 0 ? 'text-rose-400' : stopCushion < 2 ? 'text-amber-400' : 'text-slate-400';
                return (
                  <div key={pos.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs">
                    <div>
                      <button
                        type="button"
                        onClick={() => openStockWithEvidence(pos.stockCode)}
                        className="font-semibold text-slate-100 hover:text-cyan-300"
                      >
                        {pos.stockName} <span className="font-normal text-slate-500">{pos.stockCode}</span>
                      </button>
                      <span className="ml-3 text-[11px] tabular-nums text-slate-500">
                        买 {pos.buyPrice.toFixed(2)} · 止损 {pos.stopLossPrice.toFixed(2)}
                      </span>
                    </div>
                    <div className="flex items-center gap-4 tabular-nums">
                      <span className={`font-semibold ${getDirectionTextClass(pnlPct, settings.colorScheme)}`}>
                        {formatPct(pnlPct)}
                      </span>
                      <span className={`text-[11px] ${cushionClass}`}>安全垫 {Number.isFinite(stopCushion) ? stopCushion.toFixed(1) + '%' : '--'}</span>
                      <button
                        type="button"
                        onClick={() => toggleRealFollowOnPosition(strategy.id, pos.stockCode)}
                        className={pos.realFollowed ? 'text-[11px] font-medium text-amber-300' : 'text-[11px] text-slate-400 hover:text-slate-200'}
                      >
                        {pos.realFollowed ? '✓ 已跟' : '跟单'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>,
      );
    }

    if (widgetId === 'earnings_calendar' || widgetId === 'surprise_rank') {
      return wrapDraggable(<div className="flex items-center justify-between px-4 py-3 text-xs text-(--wd-muted)">
        {widgetId === 'earnings_calendar' ? '暂无已核实的披露日程' : '暂无披露前一致预期数据'}{orderControls}
      </div>);
    }

    // holding_countdown
    const positions = ledger?.positions ?? [];
    const totalDays = Math.max(1, strategy.rules.holdingTradingDays ?? 20);
    return wrapDraggable(
      <>
        <div className="flex items-center justify-between border-b border-slate-800/50 px-4 py-2">
          <span className="text-xs font-semibold text-slate-100">持仓倒计时 ({totalDays}交易日)</span>
          {orderControls}
        </div>
        {positions.length === 0 ? (
          <div className="py-5 text-center text-xs text-slate-500">暂无倒计时持仓</div>
        ) : (
          <div className="divide-y divide-slate-800/50">
            {positions.map((pos) => {
              const curP = realMarkPrice(pos.stockCode, ledgerQuotes) ?? NaN;
              const pnlPct = ((curP - pos.buyPrice) / pos.buyPrice) * 100;
              const daysLeft = Math.max(0, pos.targetSellDaysLeft ?? 10);
              const progressPct = Math.min(100, Math.max(5, ((totalDays - daysLeft) / totalDays) * 100));
              return (
                <div key={pos.id} className="px-4 py-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <button
                        type="button"
                        onClick={() => openStockWithEvidence(pos.stockCode)}
                        className="font-semibold text-slate-100 hover:text-cyan-300"
                      >
                        {pos.stockName} <span className="font-normal text-slate-500">{pos.stockCode}</span>
                      </button>
                      <span className="ml-2 text-[11px] tabular-nums text-slate-500">
                        {pos.buyDate} @ {pos.buyPrice.toFixed(2)}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 tabular-nums">
                      <span className={`font-semibold ${getDirectionTextClass(pnlPct, settings.colorScheme)}`}>
                        {formatPct(pnlPct)}
                      </span>
                      <span className={`text-[11px] font-semibold ${daysLeft <= 1 ? 'text-amber-400' : 'text-(--wd-ink)'}`}>
                        {daysLeft <= 1 ? '明日到期' : `余 ${daysLeft} 日`}
                      </span>
                    </div>
                  </div>
                  <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-slate-800/80">
                    <div
                      className={`h-full ${daysLeft <= 1 ? 'bg-amber-500' : 'bg-(--wd-ink)'}`}
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </>,
    );
  };

  const canComparePrevVersion = Boolean(
    btResult &&
      prevBtResult &&
      prevBtResult.strategyVersion !== btResult.strategyVersion &&
      prevBtResult.rangeKey === btResult.rangeKey &&
      btResult.startDate===prevBtResult.startDate&&btResult.endDate===prevBtResult.endDate&&
      JSON.stringify(btResult.marketData)===JSON.stringify(prevBtResult.marketData),
  );

  const renderDiffBadge = (curr: number, prev: number | undefined, suffix = '%', invertGood = false) => {
    if (!canComparePrevVersion || prev === undefined) return null;
    const diff = Number((curr - prev).toFixed(2));
    if (diff === 0) return <span className="ml-1 text-[10px] text-slate-500">持平</span>;
    const better = invertGood ? diff < 0 : diff > 0;
    return (
      <span className={`ml-1 text-[10px] font-medium ${better ? 'text-emerald-400' : 'text-amber-400'}`}>
        ({diff > 0 ? '+' : ''}
        {diff}
        {suffix})
      </span>
    );
  };

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[#0b0f16]">
      {/* 顶部策略选择与状态控制带 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/60 bg-[#0d1421] px-4 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {strategies.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => {
                setActiveStrategyId(s.id);
                setConfirmingArchiveId(null);
              }}
              aria-pressed={s.id === strategy.id}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs wd-pressable ${
                s.id === strategy.id
                  ? 'border-[1.5px] border-(--wd-ink) bg-(--wd-panel) font-semibold text-(--wd-ink)'
                  : 'border border-(--wd-border) bg-(--wd-panel) text-(--wd-body) hover:border-(--wd-border-strong) hover:text-(--wd-ink)'
              }`}
            >
              <span>{s.name}</span>
              <span className="rounded-full bg-(--wd-recess) px-1.5 text-[10px] font-medium tabular-nums text-(--wd-body)">v{s.version}</span>
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  s.status === 'running' ? 'bg-emerald-400' : s.status === 'paused' ? 'bg-amber-400' : 'bg-slate-500'
                }`}
              />
            </button>
          ))}
          <button
            type="button"
            onClick={() => focusChatWithTemplate('帮我在全 A 绩优实时池里新建一个策略：加权 ROE ≥ 12%、近 40 日箱体振幅 ≤ 15%，放量 1.5 倍突破箱体上沿买入')}
            className="wd-pressable inline-flex items-center gap-1 rounded-md border border-(--wd-ink)/35 bg-(--wd-panel) px-2.5 py-1 text-xs font-semibold text-(--wd-ink) hover:bg-(--wd-ink) hover:text-(--wd-panel)"
          >
            <Plus className="h-3.5 w-3.5" /> 新建策略
          </button>
        </div>

        <div className="flex items-center gap-2">
          {strategy.status === 'archived' ? (
            <span className="inline-flex items-center gap-1 text-xs text-slate-500">
              <Lock className="h-3 w-3" /> 已归档只读
            </span>
          ) : (
            <>
              {strategy.status !== 'running' ? (
                <button
                  type="button"
                  onClick={() => setStrategyStatus(strategy.id, 'running')}
                  className="wd-pressable inline-flex items-center gap-1 rounded-md bg-emerald-500 px-2.5 py-1 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                >
                  <Play className="h-3 w-3" /> 上架盯盘
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setStrategyStatus(strategy.id, 'paused')}
                  className="wd-pressable inline-flex items-center gap-1 rounded-md border border-amber-500/40 px-2.5 py-1 text-xs font-medium text-amber-300 hover:bg-amber-500/10"
                >
                  <Pause className="h-3 w-3" /> 暂停新买
                </button>
              )}

              {confirmingArchiveId === strategy.id ? (
                <div className="flex items-center gap-1.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => {
                      setStrategyStatus(strategy.id, 'archived');
                      setConfirmingArchiveId(null);
                    }}
                    className="wd-pressable rounded bg-rose-500 px-2 py-0.5 font-semibold text-white"
                  >
                    确认归档
                  </button>
                  <button type="button" onClick={() => setConfirmingArchiveId(null)} className="text-slate-400">
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmingArchiveId(strategy.id)}
                  className="wd-pressable rounded p-1 text-slate-500 hover:text-slate-200"
                  title="永久归档"
                >
                  <Archive className="h-3.5 w-3.5" />
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* 子导航 Tab 条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/50 bg-[#0b111c] px-4">
        <div className="flex items-center gap-1">
          {(
            [
              ['dashboard', '看板'],
              ['card', '规则'],
              ['screen', strategy.kind === 'box_breakout' ? (real && !editingBox ? `选股 (${real.items.length})` : '选股') : '选股'],
              ['backtest', '回测'],
            ] as [StrategySubTab, string][]
          ).map(([tab, label]) => (
            <button
              key={tab}
              type="button"
              onClick={() => setStrategySubTab(tab)}
              aria-pressed={strategySubTab === tab}
              className={`border-b-2 px-3 py-2 text-xs wd-pressable ${strategySubTab === tab ? selectedTab : idleTab}`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-4 text-[11px] tabular-nums text-slate-400">
          <span>
            模拟收益{' '}
            <b className={`text-[13px] font-bold ${getDirectionTextClass(ledgerStats.returnPct, settings.colorScheme)}`}>
              {formatPct(ledgerStats.returnPct)}
            </b>
          </span>
          <span>
            持仓 <b className="text-[13px] font-bold text-(--wd-ink)">{ledger?.positions.length ?? 0}/{strategy.rules.maxPositions}</b>
          </span>
        </div>
      </div>

      {/* 主内容区 */}
      <div key={strategySubTab} className="wd-panel-enter flex-1 overflow-y-auto">
        {strategySubTab === 'dashboard' && (
          <div>{poolHeader('看板')}{strategy.dashboardWidgets.map((wid, idx) => renderWidget(wid, idx, strategy.dashboardWidgets.length))}</div>
        )}

        {editingBox && real && (
          <BoxRulesEditor key={`${strategy.id}-${strategy.version}-${strategy.status === 'archived'}`}
            strategy={strategy} rules={draftStrategy.rules} draftSummary={real} reportLabel={reportLabel}
            optimizer={<OptimizationBar busy={isAgentThinking} embedded={isHarnessEmbedded} onSend={askAiOptimize} />}
            poolNote={poolNote} loading={pool.loading} awaitingSample={awaitingSample}
            onRetry={pool.error || pool.unavailable.length ? () => setRefresh(n => n + 1) : undefined}
            onChange={rules => setDraft({ id: strategy.id, version: strategy.version, rules })}
            onRestore={() => setDraft(undefined)}
            onSave={reset => {
              const names = describeBlocks(draftStrategy.rules).filter(b => b.state === '启用中').map(b => b.name);
              updateStrategyRules(strategy.id, draftStrategy.rules, `手动修订：${poolNames[preset]} · ${names.join('、') || '无启用积木'}`, reset);
            }}
          />
        )}
        {strategySubTab === 'card' && strategy.kind === 'earnings_surprise' && (
          <EarningsRuleCardEditor
            key={`${strategy.id}-v${strategy.version}`}
            strategy={strategy}
            onSavePatch={(patch, summary, resetLedger) => {
              updateStrategyRules(strategy.id, patch, summary, resetLedger);
            }}
            isAgentThinking={isAgentThinking}
            embedded={isHarnessEmbedded}
            onAskAiAdjust={(prompt, rules) => sendChatMessage([
              `财报策略「${strategy.name}」 ID=${strategy.id}，版本 v${strategy.version}。`,
              `已保存规则：${JSON.stringify(strategy.rules)}`, `当前草稿：${JSON.stringify(rules)}`,
              `我的调整要求：${prompt}`,
              '请结合草稿，调用 whaledesk_propose_mutation（update_strategy_rules），提交变更卡片供我确认。',
            ].join('\n'))}
          />
        )}

        {strategySubTab === 'screen' && real && (
          <div className="bg-[var(--wd-panel)]">
            {poolHeader('选股')}
            <RealBoxTable key={strategy.id+'-'+strategy.version+'-'+preset} summary={real} loading={pool.loading} emptySampleText={emptySampleText}
              colorScheme={settings.colorScheme} onOpen={openRealStock}
              onSave={() => createWatchlistGroup(`${strategy.name.slice(0, 6)}选股池`, realHits.map(item => item.stockCode))} />
          </div>
        )}
        {strategySubTab === 'screen' && !isBoxView && (
          <div className="px-4 py-6 text-xs text-(--wd-muted)">暂无披露前一致预期数据，无法核实超预期标的。</div>
        )}

        {strategySubTab === 'backtest' && (
          <div>
            {/* 区间切换控制条 */}
            {runnable && <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/50 bg-[#0e1624] px-4 py-2 text-xs">
              <div className="flex items-center gap-2 text-slate-400 tabular-nums">
                <span className="font-semibold text-slate-100">v{strategy.version}</span>
                {btResult && (
                  <span>
                    {btResult.startDate} ～ {btResult.endDate}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <div className="flex items-center gap-0.5">
                  {(
                    [
                      ['6m', '近半年'],
                      ['1y', '近1年'],
                      ['all', '全量'],
                    ] as [BacktestRangeKey, string][]
                  ).map(([rk, lbl]) => (
                    <button
                      key={rk}
                      type="button"
                      disabled={btRun?.loading}
                      onClick={() => setChosenRanges(prev=>({...prev,[strategy.id]:rk}))}
                      aria-pressed={activeRangeKey === rk}
                      className={`wd-pressable rounded px-2 py-0.5 text-[11px] ${
                        activeRangeKey === rk ? 'bg-(--wd-surface-active) font-semibold text-(--wd-ink)' : 'text-slate-400 hover:text-(--wd-ink)!'
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={!validCodes || btRun?.loading}
                  aria-busy={!!btRun?.loading}
                  onClick={runCurrentBacktest}
                  className="wd-pressable inline-flex items-center gap-1 rounded-md bg-(--wd-ink) px-2.5 py-1 text-[11px] font-semibold text-(--wd-panel) hover:opacity-85 disabled:opacity-50"
                >
                  {btRun?.loading ? <span aria-hidden="true" className="wd-spinner" /> : <Play className="h-3 w-3" />} {btRun?.loading?'回测中…':omissions.length?'按价格规则回测':btResult?'重跑':'运行回测'}
                </button>
              </div>
            </div>}

            {runnable?(
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-800/50 px-4 py-2 text-xs text-slate-400">
                <label className="flex items-center gap-2 text-slate-300">回测标的
                  <input aria-label="回测标的" value={symbols} disabled={btRun?.loading} placeholder="输入股票代码，最多 12 只"
                    onChange={e => setSymbols(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                        e.preventDefault();
                        runCurrentBacktest();
                      }
                    }}
                    className="w-52 max-w-[55vw] rounded border border-(--wd-border-strong) bg-(--wd-panel)! focus:border-(--wd-ink) px-2 py-1 text-slate-100"/>
                </label>
                {realHits.length > 0 && <button type="button" className="wd-action" disabled={btRun?.loading}
                  onClick={() => fillSymbols([...new Set(realHits.map(hit => hit.stockCode))])}>用当前命中股</button>}
                {watchCodes.length > 0 && <button type="button" className="wd-action" disabled={btRun?.loading}
                  onClick={() => fillSymbols(watchCodes)}>用自选股</button>}
                {symbolDraft?.total !== undefined && symbolDraft.total > 12 &&
                  <span role="status">已填入前 12 只（共 {symbolDraft.total} 只）</span>}
                <span>真实日 K · 不复权 · 次交易日开盘撮合</span>
                {!!omissions.length&&<span>不计入{omissions.join('、')}筛选</span>}
                {!validCodes&&<span>请输入 1–12 个六位股票代码</span>}
              </div>
            ):<div className="flex flex-wrap items-center gap-2 px-4 py-3 text-xs text-slate-400">
              <p>年报策略缺少历史公告和机构一致预期数据，暂时无法回测。</p>
              <button type="button" className="wd-action" onClick={() => selectStock(selectedStockCode, {
                switchToMarket: true, detailTab: 'filings',
              })}>去个股公告核对</button>
            </div>}
            {runnable && btRun?.loading&&<p role="status" className="px-4 py-2 text-xs text-slate-300">正在获取行情并计算…</p>}
            {runnable && btRun?.error&&<p role="alert" className="wd-enter-fade px-4 py-2 text-xs text-rose-400">回测未完成：{btRun.error}</p>}
            {btResult && (
              <div key={btResult.generatedAt} className="wd-enter-fade">
                <details className="border-b border-slate-800/50 px-4 py-2 text-xs text-slate-400">
                  <summary className="cursor-pointer text-slate-300">行情覆盖：{btResult.marketData?.coverage.map(s=>`${s.name} ${s.availableDays}/${btResult.equityCurve.length} 日`).join(' · ')}</summary>
                  <p className="mt-1">不计分红、拆并股。缺少 K 线时不成交。</p>
                  {btResult.marketData?.coverage.filter(s=>s.missing.length>0||s.suspended.length>0).map(s=><p key={s.code} className="mt-1">{s.name}：{s.missing.length?`缺 ${s.missing.length} 日（${s.missing.join('、')}）`:''}{s.suspended.length?`；零量停牌 ${s.suspended.length} 日`:''}</p>)}
                </details>
                {canComparePrevVersion && prevBtResult && (
                  <div className="border-b border-cyan-500/25 bg-cyan-500/8 px-4 py-1.5 text-[11px] text-cyan-300 tabular-nums">
                    对照 v{prevBtResult.strategyVersion}：累计 {formatPct(prevBtResult.cumulativeReturnPct)} · 胜率 {prevBtResult.winRatePct}% · 回撤 -{prevBtResult.maxDrawdownPct}%
                  </div>
                )}

                {/* 6 格 1px 核心指标数据网格 */}
                <div className="wd-hairline-grid-wrap border-b border-slate-800/60">
                  <div className="grid grid-cols-2 wd-hairline-grid tabular-nums sm:grid-cols-3 xl:grid-cols-6">
                    <div className="bg-[#0e1624] px-4 py-3">
                      <div className="text-[11px] text-slate-400">平仓 / 在仓</div>
                      <div className="mt-0.5 text-sm font-bold text-slate-100">
                        {btResult.totalTrades} 笔 <span className="font-normal text-slate-500">/ {btResult.openPositionsCount ?? 0}</span>
                      </div>
                    </div>
                    <div className="bg-[#0e1624] px-4 py-3">
                      <div className="text-[11px] text-slate-400">胜率</div>
                      <div className="mt-0.5 text-sm font-bold text-cyan-300">
                        {btResult.winRatePct}%
                        {renderDiffBadge(btResult.winRatePct, prevBtResult?.winRatePct, '%')}
                      </div>
                    </div>
                    <div className="bg-[#0e1624] px-4 py-3">
                      <div className="text-[11px] text-slate-400">平均单笔</div>
                      <div className={`mt-0.5 text-sm font-bold ${getDirectionTextClass(btResult.avgReturnPct, settings.colorScheme)}`}>
                        {formatPct(btResult.avgReturnPct)}
                      </div>
                    </div>
                    <div className="bg-[#0e1624] px-4 py-3">
                      <div className="text-[11px] text-slate-400">组合累计</div>
                      <div className={`mt-0.5 text-sm font-bold ${getDirectionTextClass(btResult.cumulativeReturnPct, settings.colorScheme)}`}>
                        {formatPct(btResult.cumulativeReturnPct)}
                        {renderDiffBadge(btResult.cumulativeReturnPct, prevBtResult?.cumulativeReturnPct, '%')}
                      </div>
                    </div>
                    <div className="bg-[#0e1624] px-4 py-3">
                      <div className="text-[11px] text-slate-400">相对沪深300</div>
                      <div className={`mt-0.5 text-sm font-bold ${getDirectionTextClass(btResult.excessReturnPct, settings.colorScheme)}`}>
                        {formatPct(btResult.excessReturnPct)}
                      </div>
                    </div>
                    <div className="bg-[#0e1624] px-4 py-3">
                      <div className="text-[11px] text-slate-400">最大回撤</div>
                      <div className="mt-0.5 text-sm font-bold text-amber-300">
                        -{btResult.maxDrawdownPct}%
                        {renderDiffBadge(btResult.maxDrawdownPct, prevBtResult?.maxDrawdownPct, '%', true)}
                      </div>
                    </div>
                  </div>
                </div>

                {/* 满宽清透净值曲线图 */}
                <div className="border-b border-slate-800/60 bg-[#0e1624] p-4">
                  <EquityChart
                    points={btResult.equityCurve}
                    height={210}
                    strategyLabel={`${strategy.name} v${btResult.strategyVersion}`}
                  />
                </div>

                {/* 正反例双列清爽列表 */}
                <div className="grid grid-cols-1 divide-y divide-slate-800/60 bg-[#0e1624] xl:grid-cols-2 xl:divide-x xl:divide-y-0">
                  <div>
                    <div className="border-b border-slate-800/50 px-4 py-2 text-xs font-semibold text-emerald-400">
                      典型盈利样本
                    </div>
                    <div className="divide-y divide-slate-800/40">
                      {btResult.bestTrades.length === 0 ? (
                        <div className="py-6 text-center text-xs text-slate-500">暂无盈利样本</div>
                      ) : (
                        btResult.bestTrades.map((tr) => (
                          <div key={tr.id} className="px-4 py-2.5 text-xs">
                            <div className="flex items-center justify-between">
                              <button
                                type="button"
                                onClick={() => openStockWithEvidence(tr.stockCode)}
                                className="font-semibold text-slate-100 hover:text-cyan-300"
                              >
                                {tr.stockName} <span className="font-normal text-slate-500">{tr.stockCode}</span>
                              </button>
                              <span className={`font-bold tabular-nums ${getDirectionTextClass(tr.returnPct, settings.colorScheme)}`}>
                                {formatPct(tr.returnPct)}
                              </span>
                            </div>
                            <div className="mt-0.5 text-[11px] tabular-nums text-slate-500">
                              {tr.buyDate} ({tr.buyPrice}) → {tr.sellDate} ({tr.sellPrice}) · {tr.holdingDays}天 · {tr.sellReason}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>

                  <div>
                    <div className="border-b border-slate-800/50 px-4 py-2 text-xs font-semibold text-amber-400">
                      亏钱反例诊断
                    </div>
                    <div className="divide-y divide-slate-800/40">
                      {btResult.worstTrades.length === 0 ? (
                        <div className="py-6 text-center text-xs text-slate-500">暂无亏损反例</div>
                      ) : (
                        btResult.worstTrades.map((tr) => (
                          <div key={tr.id} className="px-4 py-2.5 text-xs">
                            <div className="flex items-center justify-between">
                              <button
                                type="button"
                                onClick={() => openStockWithEvidence(tr.stockCode)}
                                className="font-semibold text-slate-100 hover:text-cyan-300"
                              >
                                {tr.stockName} <span className="font-normal text-slate-500">{tr.stockCode}</span>
                              </button>
                              <div className="flex items-center gap-3">
                                <span className={`font-bold tabular-nums ${getDirectionTextClass(tr.returnPct, settings.colorScheme)}`}>
                                  {formatPct(tr.returnPct)}
                                </span>
                                <button
                                  type="button"
                                  disabled={isAgentThinking}
                                  onClick={() =>
                                    void sendChatMessage(
                                      `诊断一下回测里「${strategy.name}」在 ${tr.stockName}(${tr.stockCode}) ${tr.buyDate}买入亏了 ${tr.returnPct}% 这笔反例，怎么改规则能避坑？`,
                                    )
                                  }
                                  className="inline-flex items-center gap-0.5 text-[11px] font-medium text-amber-300 hover:underline disabled:opacity-50"
                                >
                                  <Sparkles className="h-3 w-3" /> 诊断
                                </button>
                              </div>
                            </div>
                            <div className="mt-0.5 text-[11px] tabular-nums text-slate-500">
                              {tr.buyDate} ({tr.buyPrice}) → {tr.sellDate} ({tr.sellPrice}) · {tr.sellReason}
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

const financialFields = {
  dividend_yield:'minDividendYieldPct', consensus_growth:'minConsensusGrowthPct',
  profit_positive: 'excludeLoss', profit_growth: 'minProfitGrowthPct', revenue_growth: 'minRevenueGrowthPct', roe: 'minRoePct',
} as const;
function isFinancialBlock(key: StrategyBlockKey): key is keyof typeof financialFields {
  return Object.hasOwn(financialFields, key);
}

function CheckChip({ check, reportLabel }: { check: RealBoxScreenItem['checks'][number]; reportLabel?: string }) {
  const period = check.key==='dividend_yield'?' · 近一年已实施现金分红':check.key==='consensus_growth'?' · 东方财富券商一致预期 EPS':isFinancialBlock(check.key) ? ` · 东方财富财报 ${reportLabel ?? '--'}` : '';
  return <span title={check.ruleText + period}
    className="whitespace-nowrap rounded border border-(--wd-border) px-1.5 py-0.5 text-[11px] tabular-nums">
    {check.pass === null ? '？' : check.pass ? '✓' : '×'} {check.label} {check.actualText}
  </span>;
}

function FinancialChecks({ item }: { item: RealBoxScreenItem }) {
  const checks = item.checks.filter(check => isFinancialBlock(check.key));
  return checks.length > 0 && <span className="flex flex-wrap gap-1 px-1 py-1">
    {checks.map(check => <CheckChip key={check.key} check={check} reportLabel={item.financial?.reportLabel} />)}
  </span>;
}

function FunnelStrip({ funnel }: { funnel: RealBoxScreenSummary['funnel'] }) {
  return <ol aria-label="筛选漏斗" className="m-0 flex list-none flex-wrap items-baseline gap-x-2 gap-y-1 p-0 text-[11px] text-(--wd-muted)">
    {funnel.map(step => <li key={step.key}>
      {step.key !== 'pool' && <span aria-hidden="true">→　</span>}
      {step.label} <b className="tabular-nums text-(--wd-ink)"><PulsingValue>{step.remaining}</PulsingValue></b>
      {step.key !== 'pool' && <small title={`本关淘汰 ${step.eliminated} 只`}> (-<PulsingValue>{step.eliminated}</PulsingValue>)</small>}
      {step.insufficient > 0 && <small> · 缺数 <PulsingValue>{step.insufficient}</PulsingValue></small>}
    </li>)}
  </ol>;
}

const ruleInput = 'rounded border border-(--wd-border-strong) bg-(--wd-panel)! focus:border-(--wd-ink) px-2 py-1 text-(--wd-ink)';
const ruleButton = 'wd-pressable rounded border border-(--wd-border) px-2 py-1 hover:bg-(--wd-recess) disabled:opacity-50';
const primaryButton = 'wd-pressable rounded bg-(--wd-ink) px-3 py-2 font-semibold text-(--wd-panel) disabled:opacity-50';
const boxExamples = [
  '筛出来的股票太少了，适度放宽低位和振幅',
  '切到全A绩优池，要求净利正增长且ROE≥8%',
  '关闭放量限制，先看所有低位窄幅蓄势股',
];

function OptimizationBar({ busy, embedded, earnings, onSend }: {
  busy: boolean; embedded: boolean; earnings?: boolean; onSend: (prompt: string) => Promise<void>;
}) {
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const examples = earnings ? ['把止损收紧到7%', '只看净利超预期20%以上的公司', '持有期改为15个交易日'] : boxExamples;
  return <section aria-label="口语化优化" className="space-y-2 bg-(--wd-panel) px-4 py-3 text-xs">
    <form className="flex items-stretch gap-2" onSubmit={async event => {
      event.preventDefault();
      if (!embedded || busy || sending || !prompt.trim()) return;
      setSending(true);
      setFailed(false);
      try { await onSend(prompt.trim()); }
      catch { setFailed(true); }
      finally { setSending(false); }
    }}>
      <input aria-label="用大白话告诉 DeepSeek 怎么调整" className={`${ruleInput} min-w-0 flex-1`}
        placeholder={earnings ? '用大白话告诉 DeepSeek 怎么调整，例如：把止损收紧到7%' :
          '用大白话告诉 DeepSeek 怎么调整，例如：筛出来的票太少了，换全A绩优池、放宽振幅并要求净利正增长和ROE≥8%'}
        value={prompt} onChange={e => setPrompt(e.target.value)} />
      <button type="submit" className={primaryButton} disabled={!embedded || busy || sending || !prompt.trim()}>
        {sending ? '发送中…' : '口语化优化'}
      </button>
    </form>
    <div className="flex flex-wrap gap-1.5 text-[11px] text-(--wd-muted)">
      {examples.map(example => <button type="button" key={example} onClick={() => setPrompt(example)}
        className="wd-pressable rounded-full border border-(--wd-border) px-2 py-0.5 hover:text-(--wd-ink)">{example}</button>)}
    </div>
    {!embedded && <p className="text-[11px] text-(--wd-muted)">在 DeepSeek 宿主会话中打开策略工坊，即可发送并确认提案。</p>}
    {failed && <p role="alert">发送失败，请在宿主会话中重试。</p>}
  </section>;
}

// 使用存储层可持久化的取值范围，使保存后的条件与草稿一致。
const numberSpecs = {
  minDrawdownFrom2YHighPct: ['回撤 ≥', '%', 30, 0, 90],
  boxLookbackDays: ['横盘', '日', 50, 5, 180],
  maxBoxAmplitudePct: ['振幅 ≤', '%', 15, 2, 60],
  breakoutVolumeRatio: ['量比 ≥', '倍', 1.5, 0.5, 8],
  minProfitGrowthPct: ['归母净利同比 ≥', '%', 0, -100, 1000],
  minRevenueGrowthPct: ['营收同比 ≥', '%', 0, -100, 1000],
  minDividendYieldPct:['股息率 TTM ≥','%',0,0,100], minConsensusGrowthPct:['一致预期增速 ≥','%',0,-1000,10000],
  minRoePct: ['加权 ROE ≥', '%', 8, -50, 100],
  stopLossPct: ['止损', '%', 5, 1, 50],
  positionSizePct: ['单只仓位', '%', 20, 5, 100],
  maxPositions: ['最大持仓', '只', 5, 1, 20],
  takeProfitTriggerPct: ['移动止盈门槛', '%', 20, 5, 300],
  takeProfitDrawdownPct: ['高点回撤止盈', '%', 5, 1, 50],
} as const;
type RuleNumberKey = keyof typeof numberSpecs;
function RuleNumber({ field, value, onChange }: {
  field: RuleNumberKey; value?: number | null; onChange: (value: number) => void;
}) {
  const [label, unit, fallback, min, max] = numberSpecs[field];
  const [text, setText] = useState<string | null>(null);
  return <label className="inline-flex items-baseline gap-1 whitespace-nowrap text-(--wd-muted)">
    {label}
    <input type="number" className={`${ruleInput} w-16 tabular-nums`} min={min} max={max}
      step={field === 'boxLookbackDays' || field === 'maxPositions' ? 1 : 'any'} value={text ?? value ?? fallback}
      onBlur={() => setText(null)} onChange={e => {
        const input = e.currentTarget;
        setText(input.value);
        if (input.value && input.validity.valid) onChange(input.valueAsNumber);
      }} /> {unit}
  </label>;
}

const blockFields: Partial<Record<StrategyBlockKey, readonly RuleNumberKey[]>> = {
  low: ['minDrawdownFrom2YHighPct'], box: ['boxLookbackDays', 'maxBoxAmplitudePct'], vol: ['breakoutVolumeRatio'],
  dividend_yield:['minDividendYieldPct'],consensus_growth:['minConsensusGrowthPct'],
  profit_growth: ['minProfitGrowthPct'], revenue_growth: ['minRevenueGrowthPct'], roe: ['minRoePct'],
};
const segmentNames: Record<StrategyPoolPreset, string> = {
  all_a:'全 A 本地库', quality_a:'全 A 绩优大池', bluechip:'红利蓝筹 60', watchlist: '我的自选', custom: '自定义',
};
const addLabels = { dividend_yield:'股息率 TTM',consensus_growth:'机构一致预期', profit_positive: '排除亏损', profit_growth: '净利同比 ≥ 0%', revenue_growth: '营收同比 ≥ 0%', roe: '加权 ROE ≥ 8%' };

function comparableBoxRules(r: StrategyRules) {
  return JSON.stringify([r.poolPreset ?? 'bluechip', r.customPoolCodes ?? [], describeBlocks(r),
    r.boxLookbackDays ?? 50, r.stopLossPct, r.positionSizePct, r.maxPositions, r.scanFrequency,
    r.excludeST, !!r.excludeChiNext, r.skipLimitUpBuy !== false, [...r.industries].sort(),
    r.takeProfitTriggerPct ?? 20, r.takeProfitDrawdownPct ?? 5]);
}

function BoxRulesEditor({ strategy, rules, draftSummary, optimizer, reportLabel, poolNote, loading,
  awaitingSample, onRetry, onChange, onRestore, onSave }: {
  strategy: Strategy; rules: StrategyRules; draftSummary: RealBoxScreenSummary; optimizer: React.ReactNode;
  reportLabel?: string; poolNote: string; loading: boolean; awaitingSample: boolean; onRetry?: () => void;
  onChange: (rules: StrategyRules) => void; onRestore: () => void; onSave: (reset: boolean) => void;
}) {
  const [codeText, setCodeText] = useState((rules.customPoolCodes ?? []).join('，'));
  const [resetLedger, setResetLedger] = useState(false);
  const preset = rules.poolPreset ?? 'bluechip';
  const dirty = comparableBoxRules(rules) !== comparableBoxRules(strategy.rules);
  const blocks = describeBlocks(rules);
  const missing = blocks.filter(b => b.state === '未添加');
  const disabled = rules.disabledBlocks ?? [];
  const patch = (changes: Partial<StrategyRules>) => onChange({ ...rules, ...changes });
  const numberField = (field: RuleNumberKey) => <RuleNumber key={field} field={field} value={rules[field]}
    onChange={value => patch({ [field]: value })} />;
  const invalidCode = preset === 'custom' && codeText.split(/[\s,，、;；]+/).some(code => code && !marketCode(code));
  // 现有宿主会把 0% 回撤归一化为 30%。用独立开关取消限制，避免无声更改保存值。
  const zeroDrawdown = rules.minDrawdownFrom2YHighPct === 0 && !disabled.includes('low');
  function setFinancialBlock(key: keyof typeof financialFields, add: boolean) {
    const value = key === 'profit_positive' ? add : add ? numberSpecs[financialFields[key]][2] : null;
    patch({ [financialFields[key]]: value, disabledBlocks: disabled.filter(id => id !== key) });
  }
  function blockRow({ key, name, state }: typeof blocks[number]) {
    const enabled = state === '启用中';
    return <div key={key} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5">
      <label className="inline-flex items-center gap-2 font-medium">
        <input type="checkbox" checked={enabled} className="accent-(--wd-ink)"
          onChange={() => patch({ disabledBlocks: enabled ? [...disabled, key] : disabled.filter(id => id !== key) })} />
        {key === 'box' ? '横盘箱体振幅' : key === 'price' ? '收盘突破上沿' : name}
      </label>
      <div className="flex flex-wrap items-center gap-2 text-(--wd-muted)">
        {blockFields[key]?.map(numberField)}
        {key === 'price' && '收盘价 > 箱体上沿'}
        {key === 'profit_positive' && '归母净利润 > 0'}
      </div>
      {isFinancialBlock(key) && <button type="button" aria-label={`移除${name}`} title={`移除${name}`}
        className="ml-auto px-2 text-base text-(--wd-muted) hover:text-(--wd-ink)" onClick={() => setFinancialBlock(key, false)}>×</button>}
    </div>;
  }
  const archived = strategy.status === 'archived';
  return <section aria-label="形态策略规则"
    className="min-w-0 divide-y divide-(--wd-border) bg-(--wd-panel) text-xs text-(--wd-ink)">
    {!archived && optimizer}
    <section className="space-y-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">候选股票池</h3>
        <div role="group" aria-label="候选股票池" className="inline-flex flex-wrap gap-1">
          {(Object.keys(segmentNames) as StrategyPoolPreset[]).map(id => <button type="button" key={id}
            disabled={archived} aria-pressed={preset === id} onClick={() => patch({ poolPreset: id })}
            className={`wd-pressable rounded-full border px-2.5 py-1 ${preset === id ? 'border-(--wd-ink) bg-(--wd-ink) font-semibold text-(--wd-panel)' : 'border-(--wd-border-strong) text-(--wd-body) hover:bg-(--wd-surface-active)'}`}>
            {segmentNames[id]}
          </button>)}
        </div>
        {loading && <span role="status" className="text-(--wd-muted)">行情与财报更新中…</span>}
        {onRetry && <button type="button" className={ruleButton} disabled={loading} onClick={onRetry}>重试</button>}
      </div>
      {preset === 'custom' && <input disabled={archived} aria-label="自定义代码" aria-invalid={invalidCode} className={`${ruleInput} w-full`}
        placeholder="输入 6 位沪深股票代码，用逗号或空格分隔" value={codeText} onChange={e => {
          setCodeText(e.target.value);
          patch({ customPoolCodes: parsePoolCodes(e.target.value) });
        }} />}
      {invalidCode && <p className="wd-enter-fade text-(--wd-muted)">请补全或修正代码，预览仅计算有效的沪深股票代码。</p>}
      {poolNote && <p role="status" className="text-[11px] text-(--wd-muted)">{poolNote}</p>}
      {!awaitingSample && <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-(--wd-border) pt-2">
        <FunnelStrip funnel={draftSummary.funnel} />
        <strong className="text-[13px] font-bold tabular-nums text-(--wd-ink)" aria-live="polite">预计命中：突破 <PulsingValue>{draftSummary.counts.breakout}</PulsingValue> 只 · 蓄势 <PulsingValue>{draftSummary.counts.watching}</PulsingValue> 只</strong>
      </div>}
    </section>
    {['shape', 'financial'].map(group => {
      const finance = group === 'financial';
      const rows = blocks.filter(b => isFinancialBlock(b.key) === finance && b.state !== '未添加');
      return <fieldset disabled={archived} key={group} className="min-w-0 py-2">
        <h3 className="flex flex-wrap items-baseline gap-2 px-4 pb-1 font-semibold">
          {finance ? '业绩质量积木' : '形态条件积木'}
          {finance && <small className="font-normal text-(--wd-muted)">东方财富最新已披露财报 · {reportLabel ?? '--'}</small>}
        </h3>
        {rows.length > 0 && <div className="wd-hairline-grid-wrap">
          <div className="wd-hairline-grid grid grid-cols-1 xl:grid-cols-2">{rows.map(blockRow)}</div>
        </div>}
        {finance && missing.length > 0 && <div role="group" aria-label="添加业绩积木" className="flex flex-wrap items-center gap-1.5 px-4 pt-2 text-[11px] text-(--wd-muted)">
          <span className="font-semibold text-(--wd-ink)">+ 添加业绩积木</span>
          {missing.map(({key}) => isFinancialBlock(key) && <button type="button" key={key} className="wd-action"
            onClick={() => setFinancialBlock(key, true)}>{addLabels[key]}</button>)}
        </div>}
      </fieldset>;
    })}
    <fieldset disabled={archived} className="min-w-0 space-y-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3 className="font-semibold">风控与分仓</h3>
        {numberField('stopLossPct')}{numberField('positionSizePct')}{numberField('maxPositions')}
        <label>盯盘频率 <select className={ruleInput} value={rules.scanFrequency}
          onChange={e => patch({ scanFrequency: e.target.value as ScanFrequency })}>
          <option value="close_daily">每日收盘后</option><option value="intraday_15m">盘中 15 分钟 + 收盘</option>
        </select></label>
      </div>
      <details className="text-(--wd-muted)">
        <summary className="cursor-pointer">交易限制、行业与移动止盈</summary>
        <div className="my-2 flex flex-wrap items-center gap-3">
          {([['excludeST', '排除 ST'], ['excludeChiNext', '排除创业板'], ['skipLimitUpBuy', '涨停跳过买入']] as const).map(([field, label]) =>
            <label key={field}><input type="checkbox" checked={field === 'skipLimitUpBuy' ? rules[field] !== false : !!rules[field]}
              onChange={e => patch({ [field]: e.target.checked })} /> {label}</label>)}
          {numberField('takeProfitTriggerPct')}{numberField('takeProfitDrawdownPct')}
        </div>
        <div className="flex flex-wrap gap-1">{ALL_INDUSTRIES.map(name => <button type="button" key={name} className={ruleButton}
          aria-pressed={rules.industries.includes(name)} onClick={() => patch({ industries: rules.industries.includes(name)
            ? rules.industries.filter(i => i !== name) : [...rules.industries, name] })}>{rules.industries.includes(name) && '✓ '}{name}</button>)}</div>
      </details>
      <div className="flex flex-wrap items-center gap-3 border-t border-(--wd-border) pt-2">
        <label className="text-(--wd-muted)"><input type="checkbox" checked={resetLedger}
          onChange={e => setResetLedger(e.target.checked)} /> 同步重置该策略模拟账本</label>
        {resetLedger && <span role="status" className="wd-enter-fade text-amber-400">保存后将清空该策略历史成交与持仓并恢复初始本金</span>}
        {dirty || resetLedger || invalidCode ? (
          <div className="wd-enter-fade ml-auto flex flex-wrap items-center gap-3">
            <span role="status" className="text-amber-400">有未保存修改</span>
            <button type="button" onClick={() => { setCodeText((strategy.rules.customPoolCodes ?? []).join('，')); setResetLedger(false); onRestore(); }}>还原草稿</button>
            <button type="button" className={primaryButton} disabled={invalidCode || zeroDrawdown}
              onClick={() => onSave(resetLedger)}>保存并生效（升至 v{strategy.version + 1}）</button>
          </div>
        ) : <span className="ml-auto text-(--wd-muted)">当前 v{strategy.version}</span>}
      </div>
      {zeroDrawdown && <p role="status">保存时回撤阈值须大于 0%。要取消此限制，请关闭低位回撤积木。</p>}
      <details><summary className="cursor-pointer text-(--wd-muted)">版本历史</summary><VersionHistory strategy={strategy} /></details>
    </fieldset>
  </section>;
}

export function RealBoxTable({ summary, loading, emptySampleText, colorScheme, onOpen, onSave }: {
  summary: RealBoxScreenSummary;
  loading: boolean;
  emptySampleText: string;
  colorScheme: AppSettings['colorScheme'];
  onOpen: (item: RealBoxScreenItem) => void;
  onSave: () => void;
}) {
  const [filter, setFilter] = useState<BoxFilter>('all');
  const [limit,setLimit]=useState(60);
  const { items, counts } = summary;
  const rows = filter === 'all' ? items : items.filter(item => item.status === filter);
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--wd-border)] px-4 py-2 text-xs">
        <div className="flex flex-wrap gap-1" role="group" aria-label="筛选状态">
          {filterOptions.map(key => (
            <button type="button" key={key} aria-pressed={key === filter} onClick={() => {setFilter(key);setLimit(60);}}
              className={`wd-pressable border-b-2 px-2 py-1 ${key === filter ? selectedTab : idleTab}`}>
              {key === 'all' ? '全部' : statusLabels[key]} ({key === 'all' ? Object.values(counts).reduce((a,b)=>a+b,0) : counts[key]})
            </button>
          ))}
        </div>
        <button type="button" disabled={loading || counts.breakout + counts.watching === 0}
          onClick={onSave} className="wd-action">
          <Filter className="h-3.5 w-3.5" /> 存为自选分组
        </button>
      </div>
      {rows.length === 0 ? (
        <div className="py-8 text-center text-xs text-[var(--wd-muted)]">
          {emptySampleText || '当前状态暂无标的'}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-[11px] text-[var(--wd-muted)]">
              <tr>{['标的', '状态', '现价 / 涨跌幅', '条件核对', '操作'].map(label =>
                <th key={label} className="whitespace-nowrap px-3 py-2 font-medium">{label}</th>)}</tr>
            </thead>
            <tbody>
              {rows.slice(0,limit).map(item => (
                <tr key={item.stockCode} onClick={() => onOpen(item)}
                  className="cursor-pointer border-t border-[var(--wd-border)] hover:bg-[var(--wd-hover)]">
                  <td className="whitespace-nowrap px-3 py-2.5">
                    <strong>{item.stockName}</strong>
                    <div className="text-[11px] text-(--wd-muted)">{[item.industry,item.stock.dividendYield!=null?'股息 '+item.stock.dividendYield+'%':'',item.stock.consensusProfitGrowth!=null?'一致预期 '+item.stock.consensusProfitGrowth+'%':''].filter(Boolean).join(' · ')}</div>
                    {item.financial && <span title={`东方财富 · ${item.financial.reportDate}`}
                      className="ml-1.5 rounded bg-(--wd-recess) px-1.5 py-0.5 text-[10px] tabular-nums text-(--wd-muted)">{item.financial.reportLabel}</span>}
                    <div className="mt-1"><span className="wd-action text-[11px] tabular-nums">{item.stockCode}</span></div>
                  </td>
                  <td className="px-3">
                    <span className="whitespace-nowrap rounded bg-[var(--wd-recess)] px-1.5 py-0.5">{statusLabels[item.status]}</span>
                  </td>
                  <td className="whitespace-nowrap px-3 tabular-nums" title={item.latestDate ?? undefined}>
                    <div>{formatPrice(item.latestPrice)}</div>
                    <div className={getDirectionTextClass(item.changePct, colorScheme)}>{formatPct(item.changePct)}</div>
                  </td>
                  <td className="min-w-52 px-3 py-2">
                    <div className="flex flex-wrap gap-1">
                      {item.checks.map(check => <CheckChip key={check.key} check={check} reportLabel={item.financial?.reportLabel} />)}
                    </div>
                    <div className="mt-1 text-[11px] text-[var(--wd-muted)]">{item.summaryReason}</div>
                  </td>
                  <td className="whitespace-nowrap px-3">
                    <button type="button" aria-label={`查看${item.stockName}的K线`}
                      onClick={e => { e.stopPropagation(); onOpen(item); }} className="wd-action">看K线 →</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length>limit && <button className="wd-action m-2" onClick={()=>setLimit(n=>n+60)}>展开更多</button>}
        </div>
      )}
    </>
  );
}

/** 轻量化白话规则编辑器（1px 分割线双栏布局） */
const EarningsRuleCardEditor: React.FC<{
  strategy: Strategy;
  onSavePatch: (patch: Partial<Strategy['rules']>, summary: string, resetLedger: boolean) => void;
  isAgentThinking: boolean;
  embedded: boolean;
  onAskAiAdjust: (prompt: string, rules: StrategyRules) => Promise<void>;
}> = ({ strategy, onSavePatch, isAgentThinking, embedded, onAskAiAdjust }) => {
  const r = strategy.rules;
  const isReadOnly = strategy.status === 'archived';

  const [resetLedger, setResetLedger] = useState(false);
  const defaults = {
    excludeST: r.excludeST, excludeLoss: r.excludeLoss, excludeChiNext: Boolean(r.excludeChiNext),
    skipLimitUpBuy: r.skipLimitUpBuy !== false, minSurprise: r.minSurprisePct ?? 15,
    missingPolicy: r.missingConsensusPolicy ?? 'skip', holdDays: r.holdingTradingDays ?? 20,
    stopLoss: r.stopLossPct, posSize: r.positionSizePct, maxPos: r.maxPositions, scanFreq: r.scanFrequency,
  };
  const [changes, setChanges] = useState<Partial<typeof defaults>>({});
  const values = { ...defaults, ...changes };
  const { excludeST, excludeLoss, excludeChiNext, skipLimitUpBuy, minSurprise, missingPolicy,
    holdDays, stopLoss, posSize, maxPos, scanFreq } = values;
  const dirty = (Object.keys(changes) as (keyof typeof defaults)[]).some(key => values[key] !== defaults[key]);
  function change<K extends keyof typeof defaults>(key: K, value: typeof defaults[K]) {
    setChanges(prev => ({ ...prev, [key]: value }));
  }
  function currentRules(): StrategyRules {
    return {
      ...r,
      excludeST,
      excludeLoss,
      excludeChiNext,
      skipLimitUpBuy,
      stopLossPct: Math.max(1, Math.min(50, stopLoss)),
      positionSizePct: Math.max(5, Math.min(100, posSize)),
      maxPositions: Math.max(1, Math.min(20, Math.round(maxPos))),
      scanFrequency: scanFreq,
      minSurprisePct: Math.max(1, Math.min(200, minSurprise)),
      missingConsensusPolicy: missingPolicy,
      holdingTradingDays: Math.max(1, Math.min(250, Math.round(holdDays))),
    };
  }
  const handleSave = () => {
    if (isReadOnly) return;
    const rules = currentRules();
    onSavePatch(rules, `手动修订：超预期≥+${rules.minSurprisePct}pct / 缺预期${missingPolicy === 'skip' ? '跳过' : '兜底'} / 持${rules.holdingTradingDays}日 / 止损-${rules.stopLossPct}%`, resetLedger);
  };

  return (
    <div className="divide-y divide-slate-800/60 bg-[#0e1624]">
      {!isReadOnly && <OptimizationBar earnings embedded={embedded} busy={isAgentThinking}
        onSend={prompt => onAskAiAdjust(prompt, currentRules())} />}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs">
        <div className="truncate text-slate-400">原始想法：“{strategy.rawIdea}”</div>
      </div>

      <fieldset
        disabled={isReadOnly}
        className="grid grid-cols-1 divide-y divide-slate-800/60 disabled:opacity-70 lg:grid-cols-2 lg:divide-x lg:divide-y-0"
      >
        <div className="space-y-3 p-4 text-xs">
          <div className="font-semibold text-slate-100">选股与触发条件</div>
          <div className="flex flex-wrap gap-4 text-[11px] text-slate-300">
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={excludeST} onChange={(e) => change('excludeST', e.target.checked)} />
              排除 ST
            </label>
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={excludeLoss} onChange={(e) => change('excludeLoss', e.target.checked)} />
              排除亏损
            </label>
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={excludeChiNext} onChange={(e) => change('excludeChiNext', e.target.checked)} />
              排除创业板
            </label>
          </div>

          <label className="block">
            <span className="text-[11px] text-slate-400">净利超一致预期 ≥ (pct)</span>
            <input
              type="number"
              min={1}
              max={200}
              value={minSurprise}
              onChange={(e) => change('minSurprise', Number(e.target.value))}
              className="mt-1 w-full rounded-md border border-slate-800 bg-[#0a101b] px-2.5 py-1 tabular-nums text-slate-100"
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => change('missingPolicy', 'skip')}
              aria-pressed={missingPolicy === 'skip'}
              className={`rounded-md border px-2.5 py-1.5 text-left text-[11px] ${
                missingPolicy === 'skip' ? 'border-(--wd-ink) bg-(--wd-recess) font-semibold text-(--wd-ink)' : 'border-slate-800 text-slate-400'
              }`}
            >
              无预期覆盖跳过
            </button>
            <button
              type="button"
              onClick={() => change('missingPolicy', 'use_forecast_or_yoy')}
              aria-pressed={missingPolicy === 'use_forecast_or_yoy'}
              className={`rounded-md border px-2.5 py-1.5 text-left text-[11px] ${
                missingPolicy === 'use_forecast_or_yoy'
                  ? 'border-(--wd-ink) bg-(--wd-recess) font-semibold text-(--wd-ink)'
                  : 'border-slate-800 text-slate-400'
              }`}
            >
              同比≥30% 兜底
            </button>
          </div>

        </div>

        <div className="space-y-3 p-4 text-xs">
          <div className="font-semibold text-slate-100">风控与分仓</div>
          <div className="grid grid-cols-2 gap-2.5">
            <label className="block">
              <span className="text-[11px] text-slate-400">持有交易日数</span>
              <input
                type="number"
                min={1}
                max={250}
                value={holdDays}
                onChange={(e) => change('holdDays', Number(e.target.value))}
                className="mt-1 w-full rounded-md border border-slate-800 bg-[#0a101b] px-2 py-1 tabular-nums text-slate-100"
              />
            </label>

            <label className="block">
              <span className="text-[11px] text-slate-400">止损线 (%)</span>
              <input
                type="number"
                min={1}
                max={50}
                value={stopLoss}
                onChange={(e) => change('stopLoss', Number(e.target.value))}
                className="mt-1 w-full rounded-md border border-slate-800 bg-[#0a101b] px-2 py-1 tabular-nums text-slate-100"
              />
            </label>

            <label className="block">
              <span className="text-[11px] text-slate-400">单只仓位 (%)</span>
              <input
                type="number"
                min={5}
                max={100}
                value={posSize}
                onChange={(e) => change('posSize', Number(e.target.value))}
                className="mt-1 w-full rounded-md border border-slate-800 bg-[#0a101b] px-2 py-1 tabular-nums text-slate-100"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-slate-400">最大持仓只数</span>
              <input
                type="number"
                min={1}
                max={20}
                value={maxPos}
                onChange={(e) => change('maxPos', Number(e.target.value))}
                className="mt-1 w-full rounded-md border border-slate-800 bg-[#0a101b] px-2 py-1 tabular-nums text-slate-100"
              />
            </label>

            <label className="col-span-2 flex items-center gap-2 text-[11px] text-slate-300">
              <input type="checkbox" checked={skipLimitUpBuy} onChange={(e) => change('skipLimitUpBuy', e.target.checked)} />
              开盘一字涨停直接放弃
            </label>

            <label className="col-span-2 block">
              <span className="text-[11px] text-slate-400">扫盘频率</span>
              <select
                value={scanFreq}
                onChange={(e) => change('scanFreq', e.target.value as ScanFrequency)}
                className="mt-1 w-full rounded-md border border-slate-800 bg-[#0a101b] px-2 py-1 text-slate-100"
              >
                <option value="intraday_15m">盘中 15 分钟 + 收盘</option>
                <option value="close_daily">每日收盘后</option>
              </select>
            </label>
          </div>
        </div>
      </fieldset>

      {!isReadOnly && (
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
          <label className="flex items-center gap-2 text-slate-400">
            <input type="checkbox" checked={resetLedger} onChange={(e) => setResetLedger(e.target.checked)} />
            同步重置该策略模拟账本
          </label>
          {resetLedger && <span role="status" className="wd-enter-fade text-amber-400">保存后将清空该策略历史成交与持仓并恢复初始本金</span>}
          {dirty || resetLedger ? <div className="wd-enter-fade flex flex-wrap items-center gap-3">
            <span role="status" className="text-amber-400">有未保存修改</span>
            <button type="button" onClick={() => { setChanges({}); setResetLedger(false); }}>还原草稿</button>
            <button type="button" onClick={handleSave} className={primaryButton}>保存并生效（升至 v{strategy.version + 1}）</button>
          </div> : <span className="text-(--wd-muted)">当前 v{strategy.version}</span>}
        </div>
      )}

      <div className="px-4 py-3">
        <div className="mb-2 text-xs font-semibold text-slate-300">版本历史</div>
        <VersionHistory strategy={strategy} />
      </div>
    </div>
  );
};

function VersionHistory({ strategy }: { strategy: Strategy }) {
  return (
        <div className="divide-y divide-slate-800/40 text-xs">
          {strategy.versionHistory.map((h) => (
            <div key={h.version} className="py-2">
              <div className="flex items-baseline justify-between gap-3">
                <div>
                  <span className="mr-2 font-mono text-[11px] text-cyan-400">v{h.version}</span>
                  <span className="text-slate-200">{h.summary}</span>
                </div>
                <span className="shrink-0 text-[11px] tabular-nums text-slate-500">{h.updatedAt}</span>
              </div>
              {h.archivedLedger && (
                <div className="mt-1 text-[11px] tabular-nums text-slate-400">
                  封存战绩：期末 ¥{h.archivedLedger.finalValue.toLocaleString()} ({formatPct(h.archivedLedger.finalReturnPct)}) · 胜率{' '}
                  {h.archivedLedger.closedTrades > 0 ? `${h.archivedLedger.closedWinRatePct}%` : '--'} · 回撤 -{h.archivedLedger.maxDrawdownPct}%
                </div>
              )}
            </div>
          ))}
        </div>
  );
}
