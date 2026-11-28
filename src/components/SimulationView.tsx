import { PulsingValue } from '../utils/useValuePulse';
import React, { useRef, useState } from 'react';
import { Activity, ArrowUpRight, CheckCheck, PlayCircle, Plus } from 'lucide-react';
import { evaluateLedger, realMarkPrice } from '../engine/strategyEngine';
import { useWorkbench } from '../store/useWorkbenchStore';
import { formatPct, formatPrice, getDirectionTextClass } from '../utils/format';
import { InlineEditor } from './MarketView';
import { EquityChart } from './EquityChart';

function formatSignedYuan(amount: number) {
  if (!Number.isFinite(amount)) return '--';
  const rounded = Number(amount.toFixed(2));
  const abs = Math.abs(rounded).toLocaleString('en-US');
  if (rounded === 0) return '¥0';
  return `${rounded < 0 ? '-' : '+'}¥${abs}`;
}

/**
 * 模拟盘与统一信号中心：以净值曲线 + 1px 细线核心数据网格为中心，告别层层嵌套卡片与冗余说明条
 */
export const SimulationView: React.FC = () => {
  const {
    strategies,
    ledgers,
    ledgerQuotes,
    scanReports,
    isScanningLedgers,
    signals,
    unreadSignalsCount,
    settings,
    selectStock,
    markAllSignalsRead,
    toggleRealFollowOnSignal,
    toggleRealFollowOnPosition,
    updatePositionRealCost,
    triggerScanAllRunning,
    manualSimBuy,
    manualSimSell,
    updateOrderNote,
    updateSignalNote,
    navigateToSignalEvidence,
  } = useWorkbench();

  const [selectedLedgerId, setSelectedLedgerId] = useState<string>(strategies[0]?.id ?? 'strat-laodeng');
  const [signalFilter, setSignalFilter] = useState<'all' | 'unread' | 'urgent' | 'followed'>('all');
  const [editingNoteOrderId, setEditingNoteOrderId] = useState<string | null>(null);
  const [noteDraft, setNoteDraft] = useState('');
  const [editingSigNoteId, setEditingSigNoteId] = useState<string | null>(null);
  const [sigNoteDraft, setSigNoteDraft] = useState('');
  const [editingCostKey, setEditingCostKey] = useState<string | null>(null);
  const [costDraft, setCostDraft] = useState('');
  const [manualQuery, setManualQuery] = useState('');
  const [manualShares, setManualShares] = useState('');
  const [busyLedgers, setBusyLedgers] = useState<ReadonlySet<string>>(new Set());
  const [confirmSellCode, setConfirmSellCode] = useState<string | null>(null);

  const orderBusy = useRef(new Set<string>());
  const skipImeSubmit = useRef(false);
  const formVersion = useRef(0);
  const composing = useRef(false);
  const changeLedger = (id: string) => {
    if (id === selectedLedgerId) return;
    formVersion.current++;
    setSelectedLedgerId(id);
    setManualQuery('');
    setManualShares('');
    setConfirmSellCode(null);
    composing.current = false;
  };

  if (strategies.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-8 text-xs text-slate-500">
        暂无策略账本
      </div>
    );
  }

  const activeStrategy = strategies.find((s) => s.id === selectedLedgerId) ?? strategies[0];
  const activeLedger = ledgers[activeStrategy.id];
  const manualBusy = busyLedgers.has(activeStrategy.id);
  const activeReport = scanReports?.[activeStrategy.id];
  const formatScanClock = (iso?: string) => {
    if (!iso) return '尚未扫盘';
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return iso.slice(0, 16);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const handleManualBuy = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (composing.current || skipImeSubmit.current || orderBusy.current.has(activeStrategy.id) || !manualQuery.trim() || typeof manualSimBuy !== 'function') return;
    orderBusy.current.add(activeStrategy.id);
    const version = formVersion.current;
    setBusyLedgers(new Set(orderBusy.current));
    try {
      const parsedShares = manualShares.trim() ? Number(manualShares) : undefined;
      const ok = await manualSimBuy(activeStrategy.id, manualQuery.trim(), parsedShares);
      if (ok && version === formVersion.current) {
        setManualQuery('');
        setManualShares('');
      }
    } finally {
      orderBusy.current.delete(activeStrategy.id);
      setBusyLedgers(new Set(orderBusy.current));
    }
  };
  const handleManualSell = async (code: string) => {
    if (orderBusy.current.has(activeStrategy.id) || typeof manualSimSell !== 'function') return;
    orderBusy.current.add(activeStrategy.id);
    const version = formVersion.current;
    setBusyLedgers(new Set(orderBusy.current));
    try {
      await manualSimSell(activeStrategy.id, code);
      if (version === formVersion.current) setConfirmSellCode(null);
    } finally {
      orderBusy.current.delete(activeStrategy.id);
      setBusyLedgers(new Set(orderBusy.current));
    }
  };
  const activeStats = activeLedger
    ? evaluateLedger(activeLedger, ledgerQuotes, { strictReal: true })
    : {
        hasIncompleteQuotes: false,
        marketValue: 0,
        totalValue: activeStrategy.rules.initialCapital,
        totalPnl: 0,
        returnPct: 0,
        closedTrades: 0,
        winRatePct: 0,
        maxDrawdownPct: 0,
      };

  const allLedgerTotals = strategies.reduce(
    (acc, s) => {
      const ld = ledgers[s.id];
      if (!ld) return acc;
      const ev = evaluateLedger(ld, ledgerQuotes, { strictReal: true });
      acc.initial += ld.initialCapital;
      acc.totalValue += ev.totalValue;
      acc.positions += ld.positions.length;
      for (const p of ld.positions) {
        const date = ledgerQuotes[p.stockCode]?.date;
        if (date && date > acc.dataDate) acc.dataDate = date;
      }
      acc.followed += ld.positions.filter((p) => p.realFollowed).length;
      return acc;
    },
    { initial: 0, totalValue: 0, positions: 0, followed: 0, dataDate: '' },
  );
  const overallPnl = allLedgerTotals.totalValue - allLedgerTotals.initial;
  const overallRetPct =
    allLedgerTotals.initial > 0 ? Number(((overallPnl / allLedgerTotals.initial) * 100).toFixed(2)) : 0;

  const filteredSignals = signals.filter((s) => {
    if (signalFilter === 'unread') return !s.read;
    if (signalFilter === 'urgent') return s.isUrgent;
    if (signalFilter === 'followed') return s.realFollowed;
    return true;
  });

  const statusText = (status: string) => {
    if (status === 'filled') return { text: '已成交', cls: 'text-emerald-400' };
    if (status === 'skipped_limit_up') return { text: '一字涨停放弃', cls: 'text-rose-400' };
    if (status === 'skipped_no_cash') return { text: '仓位或资金不足', cls: 'text-amber-400' };
    return { text: '跌停排队', cls: 'text-amber-400' };
  };

  return (
    <div className="h-full overflow-y-auto bg-[#0b0f16]">
      {/* 1. 顶部满宽 1px 全策略总账数据条 */}
      <div className="wd-hairline-grid-wrap border-b border-slate-800/60">
        <div className="grid grid-cols-2 wd-hairline-grid tabular-nums sm:grid-cols-4">
          <div className="bg-[#0e1624] px-4 py-2.5">
            <div className="text-[11px] text-slate-400">全策略总资产 ({strategies.length}账本)</div>
            <div className="mt-0.5 text-xl font-bold tracking-tight text-(--wd-ink)"><PulsingValue>{Number.isFinite(allLedgerTotals.totalValue) ? '¥' + Number(allLedgerTotals.totalValue.toFixed(2)).toLocaleString() : '--'}</PulsingValue></div>
            <div className="text-[10.5px] text-(--wd-muted)">
              真实腾讯日 K 盯市 · {allLedgerTotals.positions === 0 ? '空仓待扫盘' :
                allLedgerTotals.dataDate ? '数据日 ' + allLedgerTotals.dataDate.slice(5) : '待真实行情'}
            </div>
            {!Number.isFinite(allLedgerTotals.totalValue) && <span className="text-xs text-(--wd-muted)">部分持仓待真实行情</span>}
          </div>
          <div className="bg-[#0e1624] px-4 py-2.5">
            <div className="text-[11px] text-slate-400">汇总累计盈亏</div>
            <div className={`mt-0.5 text-xl font-bold tracking-tight ${getDirectionTextClass(overallPnl, settings.colorScheme)}`}>
              <PulsingValue>{Number.isFinite(overallPnl) ? `${formatSignedYuan(overallPnl)} (${formatPct(overallRetPct)})` : '--'}</PulsingValue>
            </div>
          </div>
          <div className="bg-[#0e1624] px-4 py-2.5">
            <div className="text-[11px] text-slate-400">在仓标的</div>
            <div className="mt-0.5 text-sm font-bold text-slate-100">{allLedgerTotals.positions} 只</div>
          </div>
          <div className="bg-[#0e1624] px-4 py-2.5">
            <div className="text-[11px] text-slate-400">实盘已跟持仓</div>
            <div className="mt-0.5 text-sm font-bold text-amber-300">{allLedgerTotals.followed} 只</div>
          </div>
        </div>
      </div>

      {/* 2. 分策略账本切换带 + 立即扫盘 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/60 bg-[#0b111c] px-4 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {strategies.map((s) => {
            const ld = ledgers[s.id];
            const st = ld ? evaluateLedger(ld, ledgerQuotes, { strictReal: true }) : { returnPct: 0 };
            const active = s.id === activeStrategy.id;
            return (
              <button
                key={s.id}
                type="button"
                aria-pressed={active}
                onClick={() => changeLedger(s.id)}
                className={`inline-flex items-center gap-2 rounded-md px-2.5 py-1 text-xs wd-pressable ${
                  active ? 'border-[1.5px] border-(--wd-ink) bg-(--wd-panel) font-semibold text-(--wd-ink)' : 'border border-(--wd-border) bg-(--wd-panel) text-(--wd-body) hover:border-(--wd-border-strong) hover:text-(--wd-ink)'
                }`}
              >
                <span>{s.name}</span>
                <span className={`tabular-nums ${getDirectionTextClass(st.returnPct, settings.colorScheme)}`}>
                  {formatPct(st.returnPct)}
                </span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          disabled={isScanningLedgers}
          aria-busy={isScanningLedgers}
          onClick={() => void triggerScanAllRunning()}
          className="wd-pressable inline-flex items-center gap-1.5 rounded-md bg-(--wd-ink) px-3 py-1 text-xs font-semibold text-(--wd-panel) hover:opacity-85"
        >
          {isScanningLedgers ? <span className="wd-spinner" aria-hidden="true" /> : <PlayCircle className="h-3.5 w-3.5" />}
          {isScanningLedgers ? '真实扫盘中…' : '立即扫盘记账'}
        </button>
      </div>

      {/* 2b. 常驻真实扫盘值守状态栏（让自动扫盘运转过程与蓄势候选随时可见） */}
      <div className="flex flex-col gap-1.5 border-b border-slate-800/60 bg-(--wd-recess)/55 px-4 py-2 text-[11.5px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 text-(--wd-body)">
            <Activity className={`h-3.5 w-3.5 shrink-0 ${isScanningLedgers ? 'animate-pulse text-(--wd-accent)' : activeStrategy.status === 'running' ? 'text-emerald-400' : 'text-amber-400'}`} />
            <span className="font-medium text-(--wd-ink)">
              {activeStrategy.status === 'running'
                ? activeStrategy.rules.scanFrequency === 'intraday_15m'
                  ? '自动值守中（盘中每 15 分钟 + 15:05 收盘）'
                  : '自动值守中（每日 15:05 收盘后）'
                : activeStrategy.status === 'paused'
                  ? activeLedger?.positions.length ? '暂停自动买入 · 继续监控持仓' : '暂停自动买入 · 当前空仓'
                  : activeStrategy.status === 'archived' ? '已归档只读' : '草稿 · 自动扫盘未开启'}
            </span>
            <span className="text-(--wd-muted)">·</span>
            <span className="tabular-nums text-(--wd-muted)">
              上次扫盘：{formatScanClock(activeReport?.scannedAt ?? activeStrategy.lastScanAt)}
            </span>
            {activeReport && (
              <>
                <span className="text-(--wd-muted)">·</span>
                <span className="tabular-nums text-(--wd-body)">
                  数据日 {activeReport.dataDate || '--'} · 已扫 <b className="text-(--wd-ink)">{activeReport.scannedCount}</b> 只（突破{' '}
                  <b className="text-emerald-400">{activeReport.breakoutCount}</b> / 蓄势{' '}
                  <b className="text-(--wd-accent)">{activeReport.watchingCount}</b>）
                </span>
              </>
            )}
          </div>
          {activeReport && activeReport.filledOrdersCount === 0 && activeStrategy.status === 'running' && (
            <span className="text-[11px] text-(--wd-muted)">
              本次扫盘无新增成交
            </span>
          )}
        </div>

        {activeReport && activeReport.topWatching.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-(--wd-muted)">临近蓄势观察：</span>
            {activeReport.topWatching.map((w) => (
              <span
                key={w.code}
                className="inline-flex items-center gap-1.5 rounded-full border border-(--wd-border-strong) bg-(--wd-panel) px-2 py-0.5 tabular-nums"
              >
                <button
                  type="button"
                  onClick={() => selectStock(w.code, { switchToMarket: true })}
                  className="font-medium text-(--wd-ink) hover:text-(--wd-accent)"
                >
                  {w.name}({w.code})
                </button>
                <span className="text-(--wd-muted)">
                  {w.distToBreakoutPct !== null ? `距突破 ${w.distToBreakoutPct > 0 ? '+' : ''}${w.distToBreakoutPct.toFixed(1)}%` : ''}
                </span>
                {activeStrategy.status !== 'archived' && (
                  <button
                    type="button"
                    onClick={() => setManualQuery(w.code)}
                    className="font-medium text-(--wd-accent) hover:underline"
                    title="把此代码填入买入框"
                  >
                    试买
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 3. 核心视觉区：左 6 格 1px 细线 KPI 网格 + 右清透净值曲线图 */}
      {activeLedger && (
        <div className="grid grid-cols-1 divide-y divide-slate-800/60 border-b border-slate-800/60 xl:grid-cols-12 xl:divide-x xl:divide-y-0">
          <div className="wd-hairline-grid-wrap xl:col-span-6 flex flex-col">
            <div className="grid grid-cols-2 wd-hairline-grid tabular-nums sm:grid-cols-3 grow xl:grid-cols-2 2xl:grid-cols-3">
              <div className="bg-[#0e1624] px-4 py-3.5">
                <div className="text-[11px] text-slate-400">总资产</div>
                <div className="mt-1 text-[15px] font-bold text-slate-100"><PulsingValue key={activeStrategy.id}>{activeStats.hasIncompleteQuotes ? '--' : '¥' + activeStats.totalValue.toLocaleString()}</PulsingValue></div>
              </div>
              <div className="bg-[#0e1624] px-4 py-3.5">
                <div className="text-[11px] text-slate-400">累计收益</div>
                <div className={`mt-1 text-[15px] font-bold ${getDirectionTextClass(activeStats.returnPct, settings.colorScheme)}`}>
                  <PulsingValue key={activeStrategy.id}>{formatPct(activeStats.returnPct)}</PulsingValue>
                </div>
              </div>
              <div className="bg-[#0e1624] px-4 py-3.5">
                <div className="text-[11px] text-slate-400">已结胜率 / 回撤</div>
                <div className="mt-1 text-sm font-semibold text-slate-200">
                  {activeStats.closedTrades > 0 ? `${activeStats.winRatePct}%` : '--'} / {activeLedger.equityHistory.length ? `-${activeStats.maxDrawdownPct}%` : '--'}
                </div>
              </div>
              <div className="bg-[#0e1624] px-4 py-3.5">
                <div className="text-[11px] text-slate-400">可用现金</div>
                <div className="mt-1 text-sm font-semibold text-slate-200">¥{activeLedger.cash.toLocaleString()}</div>
              </div>
              <div className="bg-[#0e1624] px-4 py-3.5">
                <div className="text-[11px] text-slate-400">持仓市值</div>
                <div className="mt-1 text-sm font-semibold text-slate-200">{activeStats.hasIncompleteQuotes ? '--' : '¥' + activeStats.marketValue.toLocaleString()}</div>
              </div>
              <div className="bg-[#0e1624] px-4 py-3.5">
                <div className="text-[11px] text-slate-400">累计盈亏额</div>
                <div className={`mt-1 text-sm font-semibold ${getDirectionTextClass(activeStats.totalPnl, settings.colorScheme)}`}>
                  <PulsingValue key={activeStrategy.id}>{formatSignedYuan(activeStats.totalPnl)}</PulsingValue>
                </div>
              </div>
            </div>
          </div>

          <div className="bg-[#0e1624] p-4 xl:col-span-6">
            <EquityChart
              points={activeLedger.equityHistory.map((h) => ({
                date: h.date,
                strategyPct: h.returnPct,
                hs300Pct: h.hs300Pct,
              }))}
              height={166}
              strategyLabel={activeStrategy.name}
            />
          </div>
        </div>
      )}

      {/* 4. 当前模拟持仓表格（扁平清爽无多余外框） */}
      {activeLedger && (
        <section className="border-b border-slate-800/60 bg-[#0e1624]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/50 px-4 py-2.5 text-xs">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-slate-100">模拟持仓 ({activeLedger.positions.length})</span>
              <span className="tabular-nums text-[11px] text-slate-500">
                单只 {activeStrategy.rules.positionSizePct}% · 上限 {activeStrategy.rules.maxPositions} 只
              </span>
              {activeStats.hasIncompleteQuotes && <span className="text-[11px] text-(--wd-muted)">部分持仓待真实行情</span>}
            </div>
            {activeStrategy.status !== 'archived' && (
              <form onSubmit={handleManualBuy}
                onCompositionStart={() => { composing.current = true; }}
                onCompositionEnd={() => { composing.current = false; }}
                onKeyDown={e => {
                  if (e.key === 'Enter' && (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229 || composing.current)) {
                    skipImeSubmit.current = true;
                    window.setTimeout(() => { skipImeSubmit.current = false; }, 0);
                  }
                }} className="flex flex-wrap items-center gap-1.5">
                <input
                  type="text"
                  disabled={manualBusy}
                  value={manualQuery}
                  onChange={(e) => setManualQuery(e.target.value)}
                  placeholder="代码/简称（如 600011）"
                  aria-label="手动模拟买入标的"
                  className="w-36 rounded-md border border-(--wd-border-strong) bg-(--wd-recess) px-2 py-1 text-[11.5px] text-(--wd-ink) placeholder-(--wd-muted) focus:border-(--wd-ink) focus:outline-none"
                />
                <input
                  type="number"
                  min={100}
                  step={100}
                  disabled={manualBusy}
                  value={manualShares}
                  onChange={(e) => setManualShares(e.target.value)}
                  placeholder="股数(默认按仓位)"
                  aria-label="手动模拟买入股数"
                  className="w-28 rounded-md border border-(--wd-border-strong) bg-(--wd-recess) px-2 py-1 text-[11.5px] tabular-nums text-(--wd-ink) placeholder-(--wd-muted) focus:border-(--wd-ink) focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={manualBusy || !manualQuery.trim()}
                  className="wd-pressable inline-flex items-center gap-1 rounded-md border border-(--wd-border-strong) bg-(--wd-panel) px-2.5 py-1 text-[11.5px] font-medium text-(--wd-ink) hover:bg-(--wd-surface-active) disabled:opacity-45"
                >
                  <Plus className="h-3 w-3" />
                  {manualBusy ? '下单中…' : '按真实价模拟买入'}
                </button>
              </form>
            )}
          </div>
          {activeLedger.positions.length === 0 ? (
            <div className="py-6 text-center text-xs text-slate-500">当前空仓</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800/50 text-[11px] text-slate-500">
                  <tr>
                    <th className="py-2 pl-4 pr-3 font-medium">标的</th>
                    <th className="py-2 pr-3 text-right font-medium">股数</th>
                    <th className="py-2 pr-3 text-right font-medium">成本 / 现价</th>
                    <th className="py-2 pr-3 text-right font-medium">市值</th>
                    <th className="py-2 pr-3 text-right font-medium">浮盈亏</th>
                    <th className="py-2 pr-3 font-medium">止损 / 到期</th>
                    <th className="py-2 pr-4 text-right font-medium">实盘跟单</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/40 tabular-nums">
                  {activeLedger.positions.map((pos) => {
                    const curP = realMarkPrice(pos.stockCode, ledgerQuotes);
                    const pnlAmt = curP === undefined ? NaN : (curP - pos.buyPrice) * pos.shares;
                    const pnlPct = pnlAmt / (pos.buyPrice * pos.shares) * 100;
                    const realPnlPct = curP !== undefined && pos.realFollowed && pos.realCostPrice
                      ? ((curP - pos.realCostPrice) / pos.realCostPrice) * 100 : null;
                    const costKey = `${activeStrategy.id}:${pos.stockCode}`;

                    return (
                      <tr key={pos.id} className="hover:bg-slate-800/30">
                        <td className="py-2.5 pl-4 pr-3">
                          <button
                            type="button"
                            onClick={() => selectStock(pos.stockCode, { switchToMarket: true })}
                            className="font-semibold text-slate-100 hover:underline"
                          >
                            {pos.stockName}
                          </button>
                          <span className="ml-1.5 text-[11px] text-slate-500">{pos.stockCode}</span>
                        </td>
                        <td className="py-2.5 pr-3 text-right text-slate-300">{pos.shares.toLocaleString()}</td>
                        <td className="py-2.5 pr-3 text-right">
                          <span className="text-slate-500">{pos.buyPrice.toFixed(2)}</span> /{' '}
                          <b className="text-slate-100">{formatPrice(curP)}</b>
                        </td>
                        <td className="py-2.5 pr-3 text-right text-slate-300">
                          {curP === undefined ? '--' : '¥' + Number((curP * pos.shares).toFixed(2)).toLocaleString()}
                        </td>
                        <td className={`py-2.5 pr-3 text-right font-semibold ${getDirectionTextClass(pnlPct, settings.colorScheme)}`}>
                          {curP === undefined ? '--（待真实行情）' : `${formatSignedYuan(pnlAmt)} (${formatPct(pnlPct)})`}
                        </td>
                        <td className="py-2.5 pr-3 text-[11px] text-slate-400">
                          止损 {pos.stopLossPrice.toFixed(2)}
                          {pos.targetSellDaysLeft !== undefined && (
                            <span className="ml-2 text-amber-300">余 {pos.targetSellDaysLeft} 日</span>
                          )}
                        </td>
                        <td className="py-2.5 pr-4 text-right">
                          <div className="flex flex-col items-end gap-1">
                            <div className="flex items-center gap-1.5">
                              {activeStrategy.status !== 'archived' && confirmSellCode === pos.stockCode ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={manualBusy}
                                    onClick={() => void handleManualSell(pos.stockCode)}
                                    className="wd-pressable rounded-full bg-rose-700 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-rose-800 disabled:opacity-50"
                                  >
                                    卖出可用股数
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmSellCode(null)}
                                    className="text-[11px] text-slate-400 hover:text-slate-200"
                                  >
                                    取消
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => toggleRealFollowOnPosition(activeStrategy.id, pos.stockCode)}
                                    className={`wd-pressable rounded-full border border-(--wd-border-strong) px-2 py-0.5 text-[11px] font-medium ${
                                      pos.realFollowed
                                        ? 'bg-amber-500/15 text-amber-300'
                                        : 'bg-(--wd-panel) text-(--wd-ink) hover:bg-(--wd-surface-active)'
                                    }`}
                                  >
                                    {pos.realFollowed ? '✓ 已跟单' : '跟单'}
                                  </button>
                                  {activeStrategy.status !== 'archived' && (
                                    <button
                                      type="button"
                                      onClick={() => setConfirmSellCode(pos.stockCode)}
                                      className="wd-pressable rounded-full border border-(--wd-border) px-2 py-0.5 text-[11px] text-slate-400 hover:border-rose-500/50 hover:text-rose-300"
                                    >
                                      卖出
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                            {pos.realFollowed && <>
                              {editingCostKey === costKey && (
                                <InlineEditor label="修改实盘成本" numeric value={costDraft} onChange={setCostDraft}
                                  disabled={!!costDraft && (!Number.isFinite(Number(costDraft)) || Number(costDraft) <= 0)}
                                  onSave={() => {
                                    updatePositionRealCost(activeStrategy.id, pos.stockCode, costDraft ? Number(costDraft) : undefined);
                                    setEditingCostKey(null);
                                  }} onCancel={() => setEditingCostKey(null)} />
                              )}
                              <button
                                type="button"
                                aria-expanded={editingCostKey === costKey}
                                title="修改实盘成本"
                                onClick={() => {
                                  setEditingCostKey(editingCostKey === costKey ? null : costKey);
                                  setCostDraft(String(pos.realCostPrice ?? pos.buyPrice));
                                }}
                                className="text-[10px] text-slate-500 hover:text-amber-300"
                              >
                                实盘 ¥{(pos.realCostPrice ?? pos.buyPrice).toFixed(2)}
                                {realPnlPct !== null && (
                                  <span className={`ml-1 ${getDirectionTextClass(realPnlPct, settings.colorScheme)}`}>
                                    ({formatPct(realPnlPct)})
                                  </span>
                                )}
                              </button>
                            </>}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* 5. 下半双栏：统一信号流水 + 模拟成交流水（1px 分割线，清爽无卡片套框） */}
      <div className="grid grid-cols-1 divide-y divide-slate-800/60 xl:grid-cols-12 xl:divide-x xl:divide-y-0">
        <section className="overflow-clip bg-[#0e1624] xl:col-span-6">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/50 px-4 py-2.5">
            <h3 className="text-xs font-semibold text-slate-100">信号中心</h3>
            {signals.length > 0 && <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              {(
                [
                  ['all', '全部'],
                  ['unread', '未读'],
                  ['urgent', '强提醒'],
                  ['followed', '已跟单'],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={signalFilter === k}
                  onClick={() => setSignalFilter(k)}
                  className={`wd-pressable rounded px-2 py-0.5 ${
                    signalFilter === k ? 'bg-(--wd-surface-active) font-semibold text-(--wd-ink)' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {lbl}
                </button>
              ))}
              {unreadSignalsCount > 0 && <button
                type="button"
                onClick={markAllSignalsRead}
                className="ml-1 inline-flex items-center gap-0.5 text-(--wd-body) hover:text-(--wd-ink)"
              >
                <CheckCheck className="h-3.5 w-3.5" /> 全部已读
              </button>}
            </div>}
          </div>

          <div className="divide-y divide-slate-800/50">
            {filteredSignals.length === 0 ? (
              <div className="wd-enter-fade py-8 text-center text-xs text-slate-500">
                {signals.length === 0 ? '暂无信号 · 扫盘触发买入或持仓风控提醒后会汇总在此' : '当前筛选下没有信号'}
              </div>
            ) : (
              filteredSignals.map((sig) => (
                <div
                  key={sig.id}
                  className={`wd-interactive px-4 py-3 text-xs ${
                    sig.isUrgent ? 'bg-rose-500/5' : !sig.read ? 'bg-[#0a1220]' : ''
                  }`}
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <div className="min-w-0">
                      <span className="font-semibold text-slate-100">{sig.title}</span>
                      <span className="ml-2 text-[11px] text-slate-500">{sig.strategyName}</span>
                    </div>
                    <span className="shrink-0 text-[10px] tabular-nums text-slate-500">{sig.createdAt}</span>
                  </div>
                  <p className="mt-1 text-[11px] text-slate-400">{sig.evidenceText}</p>

                  {editingSigNoteId === sig.id ? (
                    <InlineEditor label="写一条笔记…" value={sigNoteDraft} onChange={setSigNoteDraft}
                      onSave={() => { updateSignalNote(sig.id, sigNoteDraft); setEditingSigNoteId(null); }}
                      onCancel={() => setEditingSigNoteId(null)} />
                  ) : sig.note ? (
                    <div className="mt-1 text-[11px] text-slate-300">笔记：{sig.note}</div>
                  ) : null}

                  <div className="mt-2 flex items-center justify-end gap-1.5 text-[11px]">
                    <button
                      type="button"
                      aria-expanded={editingSigNoteId === sig.id}
                      onClick={() => {
                        setEditingSigNoteId(editingSigNoteId === sig.id ? null : sig.id);
                        setSigNoteDraft(sig.note ?? '');
                      }}
                      className="wd-action"
                    >
                      {sig.note ? '改笔记' : '记一句'}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleRealFollowOnSignal(sig.id)}
                      className={sig.realFollowed ? 'wd-pressable rounded-full border border-(--wd-border-strong) bg-amber-500/15 px-2 py-0.5 font-medium text-amber-300' : 'wd-action'}
                    >
                      {sig.realFollowed ? '✓ 已跟单' : '跟单'}
                    </button>
                    <button
                      type="button"
                      onClick={() => navigateToSignalEvidence(sig)}
                      className="wd-action"
                    >
                      核对 <ArrowUpRight className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </section>

        <section className="bg-[#0e1624] xl:col-span-6">
          <div className="border-b border-slate-800/50 px-4 py-2.5">
            <h3 className="text-xs font-semibold text-slate-100">模拟成交流水</h3>
          </div>
          <div className="divide-y divide-slate-800/50">
            {(activeLedger?.orders ?? []).length === 0 ? (
              <div className="py-8 text-center text-xs text-slate-500">暂无成交</div>
            ) : (
              (activeLedger?.orders ?? []).map((ord) => {
                const st = statusText(ord.status);
                return (
                  <div key={ord.id} className="px-4 py-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className={`font-bold ${getDirectionTextClass(ord.side === 'buy' ? 1 : -1, settings.colorScheme)}`}>
                          {ord.side === 'buy' ? '买' : '卖'}
                        </span>
                        <span className="font-semibold text-slate-100">{ord.stockName}</span>
                        <span className="tabular-nums text-[11px] text-slate-500">{ord.stockCode}</span>
                        <span className={`text-[10px] ${st.cls}`}>{st.text}</span>
                      </div>
                      <span className="text-[11px] tabular-nums text-slate-500">{ord.date}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums text-slate-400">
                      <span>
                        {ord.shares > 0
                          ? `${ord.shares.toLocaleString()}股 @ ${ord.price.toFixed(2)}（费 ¥${ord.fee.toFixed(2)}）`
                          : `参考价 ${ord.price.toFixed(2)}`}
                      </span>
                      {ord.pnlPct !== undefined && (
                        <span className={`font-semibold ${getDirectionTextClass(ord.pnlPct, settings.colorScheme)}`}>
                          {ord.pnlAmount !== undefined && `${formatSignedYuan(ord.pnlAmount)} `}({formatPct(ord.pnlPct)})
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-500">{ord.reason}</div>

                    <div className="mt-1.5 flex items-center justify-between gap-2 text-[11px]">
                      {editingNoteOrderId === ord.id ? (
                        <InlineEditor label="交易复盘…" value={noteDraft} onChange={setNoteDraft}
                          onSave={() => { updateOrderNote(activeStrategy.id, ord.id, noteDraft); setEditingNoteOrderId(null); }}
                          onCancel={() => setEditingNoteOrderId(null)} />
                      ) : <span className="text-slate-400">{ord.note ? `复盘：${ord.note}` : ''}</span>}
                      <button
                        type="button"
                        aria-expanded={editingNoteOrderId === ord.id}
                        onClick={() => {
                          setEditingNoteOrderId(editingNoteOrderId === ord.id ? null : ord.id);
                          setNoteDraft(ord.note ?? '');
                        }}
                        className="wd-action"
                      >
                        {ord.note ? '改复盘' : '写复盘'}
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
