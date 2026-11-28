import { PulsingValue } from '../utils/useValuePulse';
import React, { useEffect, useMemo, useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Crosshair,
  Edit3,
  Eye,
  EyeOff,
  FolderPlus,
  GripVertical,
  Pin,
  Plus,
  Search,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { A_SHARES_STOCKS, STOCK_MAP } from '../data/aSharesData';
import { buildAiBoxAnnotations, getStockQuote } from '../engine/strategyEngine';
import { useWorkbench } from '../store/useWorkbenchStore';
import type { ChartPeriod, StockDetailTab, SubIndicator } from '../types';
import {
  formatAmountShort,
  formatPct,
  formatPrice,
  formatVolumeShort,
  getDirectionTextClass,
} from '../utils/format';
import { ValuationLine } from './ValuationLine';
import { CompanyNotices } from './CompanyNotices';
import { KlineChart } from './KlineChart';
import { DailyResearchChart } from './DailyResearchChart';
import { clientFrame, useFrame, useQuoteList, useSymbolSearch } from '../data/useQuoteFeed';

const chartControl = 'wd-pressable inline-flex min-h-6 shrink-0 items-center justify-center gap-0.5 whitespace-nowrap rounded px-1 text-[11px]';
const selectedControl = 'bg-(--wd-ink) font-semibold text-(--wd-panel)';
const idleControl = 'text-(--wd-body) hover:text-(--wd-ink)';

export function InlineEditor({ label, value, onChange, onSave, onCancel, numeric = false, disabled = false }: {
  label: string; value: string; onChange: (value: string) => void;
  onSave: () => void; onCancel: () => void; numeric?: boolean; disabled?: boolean;
}) {
  return <div className="wd-enter-fade flex min-w-0 items-center gap-1.5 text-[11px]">
    <input autoFocus type={numeric ? 'number' : 'text'} step={numeric ? '0.01' : undefined}
      min={numeric ? '0.01' : undefined} aria-label={label} placeholder={label} value={value}
      onChange={e => onChange(e.target.value)}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        if (e.key !== 'Escape' && e.key !== 'Enter') return;
        e.preventDefault();
        e.stopPropagation();
        if (e.key === 'Escape') onCancel();
        else if (!disabled) onSave();
      }}
      className={`${numeric ? 'w-16 text-right' : 'min-w-0 flex-1'} rounded border border-(--wd-border-strong) bg-(--wd-panel) px-1.5 py-1 text-(--wd-ink)`} />
    <button type="button" disabled={disabled} onClick={onSave}
      className="wd-pressable shrink-0 rounded bg-(--wd-ink) px-2 py-0.5 font-semibold text-(--wd-panel) disabled:opacity-50">保存</button>
    <button type="button" onClick={onCancel} className="wd-pressable shrink-0 text-(--wd-muted)">取消</button>
  </div>;
}

function MissingQuote({ code, adjustment, part }: {
  code: string;
  adjustment: Parameters<typeof clientFrame>[1];
  part: Parameters<typeof clientFrame>[2];
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    // 与 useFrame 共用当前请求，补充其未暴露的失败状态。
    void clientFrame(code, adjustment, part).catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [code, adjustment, part]);
  return (
    <div role="status" className="flex flex-1 items-center justify-center text-sm text-slate-500">
      {failed ? `暂未取得 ${code} 的真实行情` : `正在拉取 ${code} 真实行情…`}
    </div>
  );
}

type Detail = {code:string;report:{profitYoyPct:number|null;revenueYoyPct:number|null;reportLabel:string}|null;
    dividendYieldPct:number|null;consensusGrowthPct:number|null;ratingOrgNum:number|null;targetPriceMin:number|null;
    targetPriceMax:number|null;industry:string|null;concepts:string[]};
function reportRows(facts:Detail|null) {
  const pct=(v:number|null|undefined)=>typeof v==='number'&&Number.isFinite(v)?formatPct(v):'--';
  return [
    ['股息率 TTM',pct(facts?.dividendYieldPct)],['营收同比',pct(facts?.report?.revenueYoyPct)],
    ['净利同比',pct(facts?.report?.profitYoyPct)],['一致预期增速（EPS）',pct(facts?.consensusGrowthPct)],
    ['机构覆盖',facts?.ratingOrgNum!=null?facts.ratingOrgNum+' 家':'--'],
    ['目标价区间（元）',facts?.targetPriceMin!=null || facts?.targetPriceMax!=null?
      (facts?.targetPriceMin??'--')+' – '+(facts?.targetPriceMax??'--'):'--'],
  ];
}

export const MarketView: React.FC = () => {
  const {
    selectedStockCode,
    selectStock,
    period,
    setPeriod,
    adjustMode,
    setAdjustMode,
    mainOverlays,
    toggleMainOverlay,
    subIndicator,
    setSubIndicator,
    showAnnotations,
    setShowAnnotations,
    stockDetailTab,
    setStockDetailTab,
    highlightedFiling,
    focusedKlineDate,
    selectedRange,
    setSelectedRange,
    watchlists,
    activeWatchlistId,
    setActiveWatchlistId,
    addStockToWatchlist,
    removeStockFromWatchlist,
    togglePinInWatchlist,
    reorderWatchlistStock,
    createWatchlistGroup,
    renameWatchlistGroup,
    deleteWatchlistGroup,
    annotationsByStock,
    addAnnotationsForStock,
    updateBoxAnnotationPrice,
    clearAnnotationsForStock,
    notes,
    addUserNote,
    editUserNote,
    deleteUserNote,
    settings,
    sidebarOpen,
    setSidebarOpen,
    isHarnessEmbedded,
    isAgentThinking,
    sendChatMessage,
    showToast,
  } = useWorkbench();

  const [watchlistCollapsed, setWatchlistCollapsed] = useState(() =>
    typeof window !== 'undefined' && window.innerWidth < 768);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectRangeMode, setSelectRangeMode] = useState(false);
  const cancelledRangeGesture = React.useRef(false);
  const [noteDraftsByCode, setNoteDraftsByCode] = useState<Record<string, string>>({});
  const noteInput = noteDraftsByCode[selectedStockCode] ?? '';
  const setNoteInput = (value: string) =>
    setNoteDraftsByCode(prev => ({ ...prev, [selectedStockCode]: value }));
  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editingNoteText, setEditingNoteText] = useState('');

  const [creatingGroup, setCreatingGroup] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [renamingGroupId, setRenamingGroupId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [confirmDeleteGroupId, setConfirmDeleteGroupId] = useState<string | null>(null);

  const [confirmingClear, setConfirmingClear] = useState(false);
  const [deleteNoteId, setDeleteNoteId] = useState<string | null>(null);
  useEffect(() => {
    setConfirmingClear(false);
    setDeleteNoteId(null);
    setEditingNoteId(null);
  }, [selectedStockCode]);
  useEffect(() => {
    if (period === 'intraday') {
      setSelectRangeMode(false);
      setConfirmingClear(false);
    }
  }, [period]);
  useEffect(() => {
    if (!confirmingClear) return;
    const timeout = window.setTimeout(() => setConfirmingClear(false), 3000);
    return () => window.clearTimeout(timeout);
  }, [confirmingClear]);
  useEffect(() => {
    if (!selectRangeMode && !confirmingClear) return;
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const target = e.composedPath()[0] as HTMLElement | undefined;
      if (target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName ?? '')) return;
      // Consume a chart dismissal before the embedded host handles its own Escape shortcut.
      e.preventDefault();
      e.stopImmediatePropagation();
      if (confirmingClear) {
        setConfirmingClear(false);
      } else {
        cancelledRangeGesture.current = true;
        setSelectRangeMode(false);
      }
    }
    // After the chart's window capture listener, before the host's window bubble listener.
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [selectRangeMode, confirmingClear]);

  const [dragFromIdx, setDragFromIdx] = useState<number | null>(null);

  useEffect(() => {
    if (sidebarOpen && (isHarnessEmbedded || window.innerWidth < 768)) {
      setWatchlistCollapsed(true);
    }
  }, [isHarnessEmbedded, sidebarOpen]);

  const frame = useFrame(selectedStockCode, adjustMode, period);
  const matchedFrame = frame?.source === 'tencent' && frame.stock.code === selectedStockCode ? frame : undefined;
  const canDrawBox = !!matchedFrame;
  const adjustable = period !== 'intraday' && period !== '60m';
  const showQfq = adjustable && adjustMode === 'qfq';
  const [detail,setDetail]=useState<Detail|null>(null);
  useEffect(()=>{
    const life=new AbortController();
    setDetail(null);
    fetch('/whaledesk-api/fundamentals?code='+encodeURIComponent(selectedStockCode),{signal:life.signal})
      .then(r=>r.ok?r.json():null).then(value=>{
        if(!life.signal.aborted && value?.code===selectedStockCode && Array.isArray(value.concepts)) setDetail(value);
      }).catch(()=>{});
    return ()=>life.abort();
  },[selectedStockCode,matchedFrame?.date]);
  const facts=detail?.code===selectedStockCode?detail:null;
  const stock=useMemo(()=>matchedFrame?{...matchedFrame.stock,industry:facts?.industry??'',concepts:facts?.concepts??[],
    dividendYield:facts?.dividendYieldPct??null,profitGrowth:facts?.report?.profitYoyPct??null,
    revenueGrowth:facts?.report?.revenueYoyPct??null,consensusProfitGrowth:facts?.consensusGrowthPct??null}:null,[matchedFrame,facts]);
  const ChartView = period === 'day' ? DailyResearchChart : KlineChart;
  const quote = stock ? getStockQuote(stock) : null;
  const stockAnnotations = annotationsByStock[selectedStockCode] ?? [];
  const stockNotes = notes.filter((n) => n.stockCode === selectedStockCode);


  const localHits = useMemo(() => {
    const q = searchQuery.trim().toUpperCase();
    if (!q) return [];
    return A_SHARES_STOCKS.filter(
      (s) =>
        s.code.includes(q) ||
        s.name.toUpperCase().includes(q) ||
        s.pinyin.includes(q) ||
        s.aliases?.some((a) => a.toUpperCase().includes(q)),
    );
  }, [searchQuery]);

  const activeGroup = watchlists.find((g) => g.id === activeWatchlistId) ?? watchlists[0];
  const sortedGroupCodes = useMemo(() => {
    if (!activeGroup) return [];
    const pinned = activeGroup.pinnedCodes.filter((c) => activeGroup.stockCodes.includes(c));
    const others = activeGroup.stockCodes.filter((c) => !activeGroup.pinnedCodes.includes(c));
    return [...pinned, ...others];
  }, [activeGroup]);

  const searchResults = useSymbolSearch(searchQuery, localHits);
  const listQuotes = useQuoteList(sortedGroupCodes);
  const handleQuickDrawBox = () => {
    if (!canDrawBox) return;
    const stock = matchedFrame.stock;
    const anns = buildAiBoxAnnotations(stock, 50);
    if (anns.length > 0) {
      addAnnotationsForStock(stock.code, anns);
      showToast(`已更新${stock.name}的箱体标注`);
    } else {
      showToast('当前行情数据不足，暂时无法画箱体');
    }
  };

  return (
    <div className="relative flex h-full flex-col overflow-hidden bg-(--wd-canvas) md:flex-row">
      {/* 左侧轻细自选栏 */}
      <button type="button" aria-expanded={!watchlistCollapsed} onClick={() => {
        if (!isHarnessEmbedded && sidebarOpen) setSidebarOpen(false);
        setWatchlistCollapsed(!watchlistCollapsed);
      }}
        className="wd-pressable flex shrink-0 items-center gap-1 self-start px-3 py-1 text-xs text-(--wd-body) md:hidden">
        自选 <ChevronRight className="h-3.5 w-3.5" />
      </button>
      {watchlistCollapsed ? (
        <div className="hidden w-8 shrink-0 flex-col items-center border-r border-slate-800/60 bg-(--wd-panel) py-2 md:flex">
          <button
            type="button"
            onClick={() => setWatchlistCollapsed(false)}
            title="展开自选"
            className="wd-pressable rounded p-1 text-slate-400 hover:bg-slate-800/60 hover:text-cyan-300"
          >
            <ChevronRight className="h-3.5 w-3.5" />
          </button>
          <span className="mt-3 text-[11px] tracking-widest text-slate-500 [writing-mode:vertical-rl]">自选</span>
        </div>
      ) : (
        <div className="absolute inset-y-0 left-0 z-30 flex w-56 shrink-0 flex-col border-r border-slate-800/60 bg-(--wd-panel) shadow-lg md:static md:z-auto md:w-[clamp(10rem,15vw,14rem)] md:shadow-none">
          <div className="flex items-center gap-1 border-b border-slate-800/50 p-2">
            <div className="relative flex flex-1 items-center">
              <Search className="pointer-events-none absolute left-2 h-3 w-3 text-slate-500" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="搜代码/拼音"
                className="w-full rounded-md border border-slate-800/70 bg-(--wd-recess) py-1 pr-2 pl-6 text-xs text-slate-100 placeholder-slate-500 focus:border-sky-500/70 focus:outline-none"
              />
            </div>
            <button
              type="button"
              onClick={() => setWatchlistCollapsed(true)}
              title="折叠自选栏"
              className="wd-pressable rounded p-1 text-slate-500 hover:bg-slate-800/60 hover:text-slate-200"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
            </button>
          </div>

          {!searchQuery && (
            <div className="border-b border-slate-800/50 px-2 py-1.5">
              <div className="flex flex-nowrap items-center gap-1 overflow-x-auto">
                {watchlists.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => setActiveWatchlistId(g.id)}
                    aria-pressed={activeGroup?.id === g.id}
                    className={`wd-pressable shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] ${
                      activeGroup?.id === g.id ? selectedControl : idleControl
                    }`}
                  >
                    {g.name}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => { setNewGroupName(''); setCreatingGroup(v => !v); }}
                  aria-expanded={creatingGroup}
                  title="新建分组"
                  className={`wd-pressable shrink-0 whitespace-nowrap rounded p-0.5 ${idleControl}`}
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                </button>
              </div>

              {creatingGroup && (
                <InlineEditor label="分组名" value={newGroupName} onChange={setNewGroupName}
                  disabled={!newGroupName.trim()} onSave={() => { createWatchlistGroup(newGroupName); setCreatingGroup(false); }}
                  onCancel={() => setCreatingGroup(false)} />
              )}

              {activeGroup && activeGroup.kind === 'manual' && (
                <div className="mt-1 flex items-center justify-end gap-2 text-[10px] text-slate-500">
                  {renamingGroupId === activeGroup.id && (
                    <InlineEditor label="分组名称" value={renameText} onChange={setRenameText}
                      disabled={!renameText.trim()} onSave={() => { renameWatchlistGroup(activeGroup.id, renameText); setRenamingGroupId(null); }}
                      onCancel={() => setRenamingGroupId(null)} />
                  )}
                  <button type="button" aria-expanded={renamingGroupId === activeGroup.id}
                    onClick={() => {
                      setRenameText(activeGroup.name);
                      setRenamingGroupId(renamingGroupId === activeGroup.id ? null : activeGroup.id);
                    }} className="hover:text-cyan-300">改名</button>
                  {renamingGroupId !== activeGroup.id && watchlists.length > 1 &&
                    (confirmDeleteGroupId === activeGroup.id ? (
                      <span className="wd-enter-fade inline-flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => {
                            deleteWatchlistGroup(activeGroup.id);
                            setConfirmDeleteGroupId(null);
                          }}
                          className="wd-pressable rounded bg-rose-500 px-1.5 py-0.5 text-[10px] font-semibold text-white"
                        >
                          确认删
                        </button>
                        <button type="button" onClick={() => setConfirmDeleteGroupId(null)} className="text-slate-400">
                          取消
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteGroupId(activeGroup.id)}
                        className="hover:text-rose-400"
                      >
                        删除
                      </button>
                    ))}
                </div>
              )}
            </div>
          )}

          <div className={`${searchQuery ? 'wd-enter-pop' : ''} flex-1 divide-y divide-slate-800/40 overflow-y-auto`}>
            {searchQuery ? (
              searchResults.length === 0 ? (
                <div className="p-4 text-center text-xs text-slate-500">无匹配标的</div>
              ) : (
                searchResults.map((st) => {
                  const q = A_SHARES_STOCKS.includes(st) ? null : getStockQuote(st);
                  const inGroup = activeGroup?.stockCodes.includes(st.code);
                  return (
                    <div
                      key={st.code}
                      onClick={() => {
                        selectStock(st.code);
                        setSearchQuery('');
                      }}
                      className="wd-interactive flex cursor-pointer items-center justify-between px-2.5 py-2 hover:bg-slate-800/40"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-slate-100">{st.name}</div>
                        <div className="text-[10px] tabular-nums text-slate-500">{st.code}</div>
                      </div>
                      <div className="flex items-center gap-1.5 tabular-nums">
                        <div className="text-right">
                          <div className="text-xs font-medium text-slate-200">{formatPrice(q?.latestPrice)}</div>
                          <div className={`text-[10px] ${getDirectionTextClass(q?.changePct, settings.colorScheme)}`}>
                            {formatPct(q?.changePct)}
                          </div>
                        </div>
                        {!inGroup && activeGroup && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              addStockToWatchlist(activeGroup.id, st.code);
                            }}
                            title="加自选"
                            className="wd-pressable rounded p-0.5 text-sky-400 hover:bg-sky-500/15"
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )
            ) : sortedGroupCodes.length === 0 ? (
              <div className="p-4 text-center text-xs text-slate-500">分组为空</div>
            ) : (
              sortedGroupCodes.map((code, idx) => {
                const live = matchedFrame?.stock.code === code ? matchedFrame.stock : listQuotes[code];
                const st = live ?? { code, name: STOCK_MAP[code]?.name ?? code, isSuspendedToday: false };
                const q = live ? getStockQuote(live) : null;
                const isSelected = st.code === selectedStockCode;
                const isPinned = activeGroup?.pinnedCodes.includes(code);
                const hasAiBox = (annotationsByStock[code]?.length ?? 0) > 0;
                return (
                  <div
                    key={code}
                    draggable
                    onDragStart={() => setDragFromIdx(idx)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => {
                      if (dragFromIdx !== null && activeGroup) {
                        reorderWatchlistStock(activeGroup.id, dragFromIdx, idx);
                      }
                      setDragFromIdx(null);
                    }}
                    onDragEnd={() => setDragFromIdx(null)}
                    onClick={() => selectStock(code)}
                    className={`wd-interactive group flex cursor-pointer items-center justify-between py-2 pr-2 pl-[calc(0.5rem+2.5px)] ${
                      isSelected ? 'shadow-[inset_2.5px_0_0_var(--wd-ink)] bg-(--wd-surface-active)' : 'hover:bg-(--wd-hover)'
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-1">
                      <GripVertical className="h-3 w-3 shrink-0 cursor-grab text-slate-600 opacity-0 group-hover:opacity-100" />
                      <div className="min-w-0">
                        <div className="flex items-center gap-1">
                          <span className={`truncate text-xs font-medium ${isSelected ? 'text-(--wd-ink)' : 'text-slate-300'}`}>
                            {st.name}
                          </span>
                          {hasAiBox && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />}
                          {st.isSuspendedToday && <span className="text-[10px] text-amber-400">停</span>}
                        </div>
                        <div className="text-[10px] tabular-nums text-slate-500">{st.code}</div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
                      <div className="text-right tabular-nums">
                        <div className="text-xs font-semibold text-slate-100">{formatPrice(q?.latestPrice)}</div>
                        <div className={`text-[10px] ${getDirectionTextClass(q?.changePct, settings.colorScheme)}`}>
                          {formatPct(q?.changePct)}
                        </div>
                      </div>
                      <div className="pointer-events-none flex shrink-0 flex-col gap-0.5 opacity-0 transition-opacity duration-[110ms] group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 motion-reduce:transition-none [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (activeGroup) togglePinInWatchlist(activeGroup.id, code);
                          }}
                          title={isPinned ? '取消置顶' : '置顶'}
                          className={`wd-pressable rounded p-0.5 ${isPinned ? 'text-amber-400' : 'text-slate-500 hover:text-slate-200'}`}
                        >
                          <Pin className="h-2.5 w-2.5" />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (activeGroup) removeStockFromWatchlist(activeGroup.id, code);
                          }}
                          title="移出"
                          className="wd-pressable rounded p-0.5 text-slate-500 hover:text-rose-400"
                        >
                          <Trash2 className="h-2.5 w-2.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* 右侧主盘面：单行核心报价 + 极简工具带 + 满幅无框 K 线 + 轻网格资料区 */}
      {!stock || !quote ? (
        <div className="flex min-w-0 flex-1 flex-col">
          <MissingQuote key={`${selectedStockCode}-${adjustMode}-${period}`} code={selectedStockCode}
          adjustment={period === '60m' || period === 'intraday' ? 'none' : adjustMode}
          part={period === '60m' || period === 'intraday' ? period : 'day'} />
          {facts && <section className="space-y-2 border-t border-(--wd-border) p-4 text-xs">
            <div className="flex gap-3">{(['financial','concepts'] as const).map(tab=><button type="button" key={tab}
              aria-pressed={tab===(stockDetailTab==='concepts'?'concepts':'financial')} onClick={()=>setStockDetailTab(tab)}>
              {tab==='financial'?'财务':'板块概念'}</button>)}</div>
            {stockDetailTab==='concepts'?<p>{facts.industry??'--'} · {facts.concepts.join('、')||'--'}</p>:
              <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">{reportRows(facts).map(([label,val])=><div key={label}>
                <dt className="text-(--wd-muted)">{label}</dt><dd>{val}</dd></div>)}</dl>}
          </section>}
        </div>
      ) : <div className="flex min-w-0 flex-1 flex-col overflow-y-auto bg-(--wd-panel)">
        {/* 核心报价数据条 */}
        <div className="flex shrink-0 flex-wrap items-baseline justify-between gap-x-5 gap-y-1 border-b border-slate-800/60 px-4 py-2">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
            <h1 className="m-0 text-base font-bold text-(--wd-ink)">{stock.name}</h1>
            <span className="font-mono text-xs text-slate-500">{stock.code}.{stock.exchange}</span>
            <span className="text-[11px] text-slate-400">{stock.industry}</span>
            {stock.isSuspendedToday && <span className="text-[11px] font-medium text-amber-400">停牌</span>}
            {stock.isLimitUpToday && <span className="text-[11px] font-medium text-rose-400">一字板</span>}
            <span className={`ml-1 text-xl leading-tight font-bold tabular-nums ${getDirectionTextClass(quote.changePct, settings.colorScheme)}`}>
              <PulsingValue key={stock.code}>{formatPrice(quote.latestPrice)}</PulsingValue>
            </span>
            <span className={`text-xs font-semibold tabular-nums ${getDirectionTextClass(quote.changePct, settings.colorScheme)}`}>
              {formatPct(quote.changePct)}
            </span>
            <span className="text-[11px] text-slate-500">
              {`${matchedFrame?.cached ? '缓存' : '腾讯'} · ${matchedFrame?.date.slice(5)}`}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] [&>span]:whitespace-nowrap [&_b]:font-medium tabular-nums text-slate-400">
            <span>开 <b className="text-slate-200">{formatPrice(quote.openPrice)}</b></span>
            <span>高 <b className="text-slate-200">{formatPrice(quote.highPrice)}</b></span>
            <span>低 <b className="text-slate-200">{formatPrice(quote.lowPrice)}</b></span>
            <span>量 <b className="text-slate-200">{formatVolumeShort(quote.volume)}</b></span>
            <span>额 <b className="text-slate-200">{formatAmountShort(quote.amount)}</b></span>
            <span>PE <b className="text-slate-200">{stock.peTtm !== null ? stock.peTtm.toFixed(1) : '--'}</b></span>
            <span>股息 <b className="text-slate-200">{stock.dividendYield !== null ? `${stock.dividendYield}%` : '--'}</b></span>
            <span>距2Y高 <b className="text-slate-200">{quote.drawdownFrom2YHighPct !== null ? `-${quote.drawdownFrom2YHighPct}%` : '--'}</b></span>
          </div>
        </div>

        {/* 图表极简工具带 */}
        <div className="flex shrink-0 flex-nowrap items-center justify-between gap-1 overflow-x-auto border-b border-slate-800/60 bg-(--wd-panel) px-2 py-1.5 text-xs">
          <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-(--wd-recess) p-0.5">
            <div className="inline-flex items-center gap-px">
              {(
                [
                  ['intraday', '分时'],
                  ['day', '日K'],
                  ['week', '周K'],
                  ['month', '月K'],
                  ['60m', '60分'],
                ] as [ChartPeriod, string][]
              ).map(([p, label]) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setPeriod(p)}
                  aria-pressed={period === p}
                  className={`${chartControl} ${period === p ? selectedControl : idleControl}`}
                >
                  {label}
                </button>
              ))}
            </div>

            {adjustable && <button
              type="button"
              onClick={() => setAdjustMode(adjustMode === 'qfq' ? 'none' : 'qfq')}
              aria-pressed={showQfq}
              className={`${chartControl} ${showQfq ? selectedControl : idleControl}`}
            >
              {showQfq ? '前复权' : '不复权'}
            </button>}
            <button
              type="button"
              onClick={() => toggleMainOverlay('MA')}
              aria-pressed={mainOverlays.includes('MA')}
              className={`${chartControl} ${mainOverlays.includes('MA') ? selectedControl : idleControl}`}
            >
              MA
            </button>
            <button
              type="button"
              onClick={() => toggleMainOverlay('BOLL')}
              aria-pressed={mainOverlays.includes('BOLL')}
              className={`${chartControl} ${mainOverlays.includes('BOLL') ? selectedControl : idleControl}`}
            >
              BOLL
            </button>

            <span className="mx-0.5 h-3 w-px bg-(--wd-border)" />

            {(['VOL', 'MACD', 'KDJ'] as SubIndicator[]).map((ind) => (
              <button
                key={ind}
                type="button"
                onClick={() => setSubIndicator(ind)}
                aria-pressed={subIndicator === ind}
                className={`${chartControl} ${subIndicator === ind ? selectedControl : idleControl}`}
              >
                {ind}
              </button>
            ))}
          </div>

          {(period !== 'intraday' || stockAnnotations.length > 0) && <div className="flex shrink-0 items-center gap-0.5 rounded-md bg-(--wd-recess) p-0.5">
            {period !== 'intraday' && <>
              <button
                type="button"
                onClick={() => setSelectRangeMode((v) => !v)}
                aria-pressed={selectRangeMode}
                className={`${chartControl} ${selectRangeMode ? selectedControl : idleControl}`}
              >
                <Crosshair className="h-3 w-3" />
                {selectRangeMode ? '框选中' : '框选'}
              </button>
              <button
                type="button"
                disabled={!canDrawBox}
                title={canDrawBox ? undefined : '等待当前股票真实行情加载完成后即可画箱体'}
                onClick={handleQuickDrawBox}
                className={`${chartControl} border border-(--wd-border-strong) bg-(--wd-panel) font-medium text-(--wd-ink) hover:bg-(--wd-surface-active) disabled:opacity-50`}
              >
                <Sparkles className="h-3 w-3" />
                画箱体
              </button>
            </>}
            {stockAnnotations.length > 0 && <button
              type="button"
              onClick={() => setShowAnnotations(!showAnnotations)}
              aria-pressed={showAnnotations}
              className={`${chartControl} ${showAnnotations ? selectedControl : idleControl}`}
            >
              {showAnnotations ? <Eye className="wd-enter-fade h-3 w-3" /> : <EyeOff className="wd-enter-fade h-3 w-3" />}
              标注({stockAnnotations.length})
            </button>}
            {stockAnnotations.length > 0 && (confirmingClear ? (
              <span className="wd-enter-fade inline-flex items-center gap-1">
                <button type="button" className="wd-pressable text-rose-400" onClick={() => {
                  setConfirmingClear(false);
                  clearAnnotationsForStock(stock.code);
                }}>确认清空</button>
                <button type="button" className={chartControl} onClick={() => setConfirmingClear(false)}>取消</button>
              </span>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmingClear(true)}
                title="清空标注"
                className="wd-pressable rounded p-1 text-slate-500 hover:text-rose-400"
              >
                <Trash2 className="h-3 w-3" />
              </button>
            ))}
          </div>}
        </div>

        {/* 满幅主 K 线画布（视觉中心，零多余边框与内距） */}
        <div className="min-h-[330px] flex-[3_0_0%]" onPointerDownCapture={() => { cancelledRangeGesture.current = false; }}>
          <ChartView
            stock={stock}
            hourBars={matchedFrame?.minuteBars}
            period={period}
            adjustMode={adjustable ? adjustMode : 'none'}
            mainOverlays={mainOverlays}
            subIndicator={subIndicator}
            showAiLayer={showAnnotations}
            annotations={stockAnnotations}
            colorScheme={settings.colorScheme}
            theme={settings.theme}
            locatedDate={focusedKlineDate}
            selectRangeMode={selectRangeMode}
            selectedRange={selectedRange}
            onRangeSelected={(r) => {
              if (r && cancelledRangeGesture.current) return;
              setSelectedRange(r);
              setSelectRangeMode(false);
            }}
            onUpdateBoxPrice={(annId, edge, nextQfqPrice) =>
              updateBoxAnnotationPrice(stock.code, annId, edge, nextQfqPrice)
            }
          />
        </div>

        {selectedRange && period!=='day' && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-sky-500/30 bg-sky-500/8 px-3.5 py-1 text-xs text-cyan-200">
            <span className="tabular-nums">
              框选 {selectedRange.startDate} ～ {selectedRange.endDate}（{selectedRange.barsCount} 根）
            </span>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                disabled={isAgentThinking}
                onClick={() => void sendChatMessage(`分析一下我刚才框选的 ${stock.name} 这段走势是不是低位横盘`)}
                className="font-medium text-cyan-300 hover:underline disabled:opacity-50"
              >
                AI 分析这段
              </button>
              <button type="button" onClick={() => setSelectedRange(undefined)} className="text-slate-400 hover:text-slate-200">
                清除
              </button>
            </div>
          </div>
        )}

        {/* 下方轻量资料区（1px 细线网格，零嵌套黑盒子） */}
        <div className="flex min-h-[160px] flex-[1_1_0%] flex-col overflow-clip border-t border-slate-800/60 bg-(--wd-panel)">
          <div className="flex shrink-0 items-center gap-2 border-b border-slate-800/50 px-4">
            <div className="flex items-center gap-1 overflow-x-auto">
              {(
                [
                  ['filings', '公告与年报'],
                  ['financial', '财务'],
                  ['concepts', '板块概念'],
                  ['notes', `复盘(${stockNotes.length})`],
                ] as [StockDetailTab, string][]
              ).map(([tab, label]) => (
                <button
                  key={tab}
                  type="button"
                  aria-pressed={stockDetailTab === tab}
                  onClick={() => setStockDetailTab(tab)}
                  className={`wd-pressable inline-flex h-9 shrink-0 items-center whitespace-nowrap border-b-2 px-2.5 text-xs font-medium ${
                    stockDetailTab === tab
                      ? 'border-(--wd-ink) text-(--wd-ink)'
                      : 'border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

          </div>

          <div key={stockDetailTab} className="wd-panel-enter min-h-0 flex-1 overflow-y-auto">
            {stockDetailTab === 'filings' && <CompanyNotices key={selectedStockCode} code={selectedStockCode} focusId={highlightedFiling?.filingId}/>}

            {stockDetailTab === 'financial' && <ValuationLine key={selectedStockCode} code={selectedStockCode} />}
            {stockDetailTab === 'financial' && (
              <div className="wd-hairline-grid-wrap">
                <div className="flex items-center justify-between border-b border-slate-800/50 bg-(--wd-panel) px-4 py-1.5 text-[11px] text-slate-500">
                  <span>东方财富财报 {facts?.report?.reportLabel??'--'} · 已实施分红与券商一致预期</span>
                </div>
                <div className="grid grid-cols-2 wd-hairline-grid sm:grid-cols-4">
                  {[
                    [
                      '总市值',
                      typeof stock.marketCapBillion === 'number' && Number.isFinite(stock.marketCapBillion) && stock.marketCapBillion > 0
                        ? `${stock.marketCapBillion} 亿`
                        : '--',
                    ],
                    ['PE(TTM)', typeof stock.peTtm === 'number' && Number.isFinite(stock.peTtm) ? `${stock.peTtm}x` : '--'],
                    ['市净率 PB', typeof stock.pb === 'number' && Number.isFinite(stock.pb) ? `${stock.pb}x` : '--'],
                    ...reportRows(facts),
                    ['换手率', typeof stock.turnoverRate === 'number' && Number.isFinite(stock.turnoverRate) ? `${stock.turnoverRate}%` : '--'],
                  ].map(([label, val]) => (
                    <div key={label} className="bg-(--wd-panel) px-4 py-3 tabular-nums">
                      <div className="text-[11px] text-slate-400">{label}</div>
                      <div className="mt-0.5 text-sm font-semibold text-slate-100">{val}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {stockDetailTab === 'concepts' && (
              <div className="p-4">
                <div className="mb-2.5 text-xs text-slate-400">
                  {stock.board} · <b className="text-slate-100">{stock.industry||'--'}</b>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {!stock.concepts.length && <span>--</span>}
                  {stock.concepts.map((c) => (
                    <span
                      key={c}
                      className="rounded border border-slate-800/70 bg-[#0a101b] px-2 py-0.5 text-xs text-slate-300"
                    >
                      {c}
                    </span>
                  ))}
                </div>
              </div>
            )}

            {stockDetailTab === 'notes' && (
              <div className="p-3.5">
                <div className="mb-2.5 flex gap-2">
                  <input
                    type="text"
                    value={noteInput}
                    onChange={(e) => setNoteInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                      if (e.key === 'Enter' && noteInput.trim()) {
                        addUserNote(stock.code, noteInput);
                        setNoteInput('');
                      }
                    }}
                    placeholder={`记录 ${stock.name} 复盘笔记…`}
                    className="min-w-0 flex-1 rounded-md border border-slate-800/80 bg-(--wd-panel)! px-2.5 py-1 text-xs text-(--wd-ink) placeholder-slate-500 focus:border-(--wd-ink)! focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (!noteInput.trim()) return;
                      addUserNote(stock.code, noteInput);
                      setNoteInput('');
                    }}
                    className="wd-pressable rounded-md bg-(--wd-ink) px-3 py-1 text-xs font-semibold text-(--wd-panel) hover:opacity-85"
                  >
                    保存
                  </button>
                </div>
                <div className="divide-y divide-slate-800/50">
                  {stockNotes.length === 0 ? (
                    <div className="py-4 text-center text-xs text-slate-500">暂无笔记</div>
                  ) : (
                    stockNotes.map((n) => (
                      <div key={n.id} className="py-2 text-xs">
                        <div className="flex items-start justify-between gap-2">
                          {editingNoteId === n.id ? (
                            <InlineEditor label="编辑复盘笔记" value={editingNoteText} onChange={setEditingNoteText}
                              disabled={!editingNoteText.trim()} onSave={() => { editUserNote(n.id, editingNoteText); setEditingNoteId(null); }}
                              onCancel={() => setEditingNoteId(null)} />
                          ) : <div>
                            <div className="text-slate-200">{n.content}</div>
                            <div className="mt-0.5 text-[10px] tabular-nums text-slate-500">{n.createdAt}</div>
                          </div>}
                          <div className="flex shrink-0 items-center gap-1">
                            <button type="button" aria-expanded={editingNoteId === n.id}
                              onClick={() => {
                                setDeleteNoteId(null);
                                setEditingNoteId(editingNoteId === n.id ? null : n.id);
                                setEditingNoteText(n.content);
                              }}
                              title="编辑"
                              className="wd-pressable rounded p-1 text-slate-500 hover:text-cyan-300"
                            >
                              <Edit3 className="h-3 w-3" />
                            </button>
                            {editingNoteId !== n.id && (deleteNoteId === n.id ? (
                              <span className="wd-enter-fade inline-flex items-center gap-2">
                                <button type="button" className="text-rose-400" onClick={() => {
                                  deleteUserNote(n.id);
                                  setDeleteNoteId(null);
                                }}>确认删除</button>
                                <button type="button" onClick={() => setDeleteNoteId(null)}>取消</button>
                              </span>
                            ) : <button
                              type="button"
                              onClick={() => setDeleteNoteId(n.id)}
                              title="删除"
                              className="wd-pressable rounded p-1 text-slate-500 hover:text-rose-400"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>)}
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>}
    </div>
  );
};
