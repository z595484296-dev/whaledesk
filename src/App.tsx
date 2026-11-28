import React, { useMemo, useState } from 'react';
import {
  ArrowLeft,
  CandlestickChart,
  Check,
  Compass,
  Eye,
  Home,
  PanelRightClose,
  PanelRightOpen,
  RotateCcw,
  Search,
  Settings,
  ShieldAlert,
  Wallet,
  X,
} from 'lucide-react';
import { A_SHARES_STOCKS } from './data/aSharesData';
import { getStockQuote } from './engine/strategyEngine';
import { useSymbolSearch, useIndices } from './data/useQuoteFeed';
import { DeepSeekSidebar } from './components/DeepSeekSidebar';
import { CopilotDock } from './components/CopilotDock';
import { HomeView } from './components/HomeView';
import { MarketView } from './components/MarketView';
import { SettingsView } from './components/SettingsView';
import { SimulationView } from './components/SimulationView';
import { StrategyView } from './components/StrategyView';
import type { HostTurnFeed } from './plugin/hostFeed';
import { useWorkbench, WorkbenchProvider, type HostBridgeCommand } from './store/useWorkbenchStore';
import type { ModuleKey } from './types';
import { formatPct, formatPrice, getDirectionTextClass } from './utils/format';

/** 鲸盘极简扁平品牌图标（去渐变、去发光阴影） */
export const WhaleLogo: React.FC<{ size?: 'sm' | 'md' }> = ({ size = 'md' }) => (
  <div
    className={`flex shrink-0 items-center justify-center rounded-md bg-[#254954] text-white ${
      size === 'sm' ? 'h-6 w-6' : 'h-7 w-7'
    }`}
  >
    <svg viewBox="0 0 24 24" className={size === 'sm' ? 'h-3.5 w-3.5' : 'h-4 w-4'} fill="none" stroke="currentColor" strokeWidth="2">
      <path d="M3 14c1.5-4.5 5.5-7 10-7 3.8 0 6.5 1.8 8 4.5-1.2 2.4-3.8 4.5-7.5 4.5H5.5C4 16 3 15.2 3 14Z" />
      <path d="M18 10c1.2-2.2 2.5-3.2 3.5-3.5-.2 1.8-.8 3.2-1.8 4.2" strokeLinecap="round" />
      <circle cx="9.5" cy="11.5" r="1" fill="currentColor" stroke="none" />
      <path d="M2 19c2-1 4-1 6 0s4 1 6 0 4-1 6 0" strokeLinecap="round" />
    </svg>
  </div>
);

export interface WhaleDeskShellProps {
  onExitHeroSurface?: () => void;
  inConversationTab?: boolean;
  /** 当前 DeepSeek 会话 ID（用于切换会话时重置底部副驾展开态） */
  hostSessionId?: string;
  /** 来自 DeepSeek Harness 当前会话的最新一轮实时投影 */
  hostFeed?: HostTurnFeed | null;
  copilotDock?: React.ReactNode;
  /** 从底部副驾一键切回 DeepSeek 原生「对话」Tab */
  onSwitchToHostChat?: () => void;
}

export const WorkbenchShell: React.FC<WhaleDeskShellProps> = ({
  onExitHeroSurface,
  inConversationTab = false,
  hostSessionId,
  hostFeed,
  copilotDock,
  onSwitchToHostChat,
}) => {
  const {
    activeModule,
    setActiveModule,
    unreadSignalsCount,
    selectStock,
    settings,
    sidebarOpen,
    setSidebarOpen,
    toastMessage,
    isHarnessEmbedded,
    contextSnapshot,
    removeContextKey,
    restoreAllContextKeys,
    pendingHostProposals,
    confirmHostProposal,
    dismissHostProposal,
  } = useWorkbench();

  const [lastToastText, setLastToastText] = useState(toastMessage);
  React.useEffect(() => {
    if (toastMessage !== null) setLastToastText(toastMessage);
  }, [toastMessage]);

  const [globalQuery, setGlobalQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  React.useEffect(() => {
    function focusSearch(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.altKey) return;
      const target = e.composedPath()[0] as HTMLElement | undefined;
      const typing = target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName ?? '');
      if (typing) return;
      const slash = e.key === '/' && !e.ctrlKey && !e.metaKey;
      const command = e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey) && !e.shiftKey;
      const input = searchInputRef.current;
      if ((!slash && !command) || !input) return;
      e.preventDefault();
      if (slash && typeof input.addEventListener === 'function') {
        const swallowSlash = (ev: InputEvent) => {
          if (ev.data === '/') ev.preventDefault();
        };
        input.addEventListener('beforeinput', swallowSlash, { once: true });
        window.setTimeout(() => input.removeEventListener?.('beforeinput', swallowSlash), 50);
      }
      input.focus();
      input.select();
      setSearchFocused(true);
    }
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, []);
  const searchBlurTimerRef = React.useRef<number | null>(null);
  const cancelSearchBlur = React.useCallback(() => {
    if (searchBlurTimerRef.current !== null) {
      window.clearTimeout(searchBlurTimerRef.current);
      searchBlurTimerRef.current = null;
    }
  }, []);
  React.useEffect(() => cancelSearchBlur, [cancelSearchBlur]);
  const [activeSearchIdx, setActiveSearchIdx] = useState(0);

  const localHits = useMemo(() => {
    const q = globalQuery.trim().toUpperCase();
    if (!q) return [];
    return A_SHARES_STOCKS.filter(
      (s) =>
        s.code.includes(q) ||
        s.name.toUpperCase().includes(q) ||
        s.pinyin.includes(q) ||
        s.aliases?.some((a) => a.toUpperCase().includes(q)),
    ).slice(0, 6);
  }, [globalQuery]);
  const searchHits = useSymbolSearch(globalQuery, localHits);
  const searchOpen = searchFocused && globalQuery.trim().length > 0;

  const navItems: { key: ModuleKey; label: string; shortLabel: string; icon: React.ComponentType<{ className?: string }>; badge?: number }[] = [
    { key: 'home', label: '今日首页', shortLabel: '首页', icon: Home },
    { key: 'market', label: '行情与个股', shortLabel: '行情', icon: CandlestickChart },
    { key: 'strategy', label: '策略工坊', shortLabel: '策略', icon: Compass },
    { key: 'simulation', label: '模拟盘与信号', shortLabel: '模拟盘', icon: Wallet, badge: unreadSignalsCount },
    { key: 'settings', label: '设置与数据', shortLabel: '设置', icon: Settings },
  ];

  const indices = useIndices();
  const shIndex = indices[0];
  const cybIndex = indices[2];

  const renderSearchBox = (compact: boolean) => (
    <div className={`relative ${compact ? 'w-44 sm:w-52 lg:w-60' : 'min-w-0 w-full max-w-sm'}`}>
      <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
      <input
        type="text"
        ref={searchInputRef}
        value={globalQuery}
        onFocus={() => {
          cancelSearchBlur();
          setSearchFocused(true);
          setActiveSearchIdx(0);
        }}
        onBlur={() => {
          cancelSearchBlur();
          searchBlurTimerRef.current = window.setTimeout(() => {
            searchBlurTimerRef.current = null;
            setSearchFocused(false);
          }, 180);
        }}
        onChange={(e) => {
          setGlobalQuery(e.target.value);
          if (e.target.value.trim()) setSearchFocused(true);
          setActiveSearchIdx(0);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
          if (e.key === 'Escape') {
            setSearchFocused(false);
          } else if (e.key === 'ArrowDown' && searchOpen && searchHits.length > 0) {
            e.preventDefault();
            setActiveSearchIdx((prev) => (prev + 1) % searchHits.length);
          } else if (e.key === 'ArrowUp' && searchOpen && searchHits.length > 0) {
            e.preventDefault();
            setActiveSearchIdx((prev) => (prev - 1 + searchHits.length) % searchHits.length);
          } else if (e.key === 'Enter' && searchOpen && searchHits[activeSearchIdx]) {
            e.preventDefault();
            selectStock(searchHits[activeSearchIdx].code, { switchToMarket: true });
            setGlobalQuery('');
            setSearchFocused(false);
          }
        }}
        placeholder="搜代码 / 简称 / 拼音 (Ctrl+K)"
        className="w-full rounded-md border border-(--wd-border-strong) bg-(--wd-recess) py-1.5 pr-3 pl-8 text-xs text-slate-100 placeholder-slate-500 focus-within:border-(--wd-ink) focus:outline-none"
      />
      {searchOpen && (
        <div className="wd-enter-pop absolute top-full right-0 left-0 z-50 mt-1 overflow-hidden rounded-lg border border-slate-800/80 bg-[#0e1624] shadow-lg">
          {searchHits.length === 0 ? (
            <div className="p-3 text-center text-xs text-slate-500">无匹配标的</div>
          ) : (
            searchHits.map((st, idx) => {
              const q = A_SHARES_STOCKS.includes(st) ? null : getStockQuote(st);
              return (
                <button
                  key={st.code}
                  type="button"
                  onMouseDown={() => {
                    selectStock(st.code, { switchToMarket: true });
                    setGlobalQuery('');
                  }}
                  className={`flex w-full items-center justify-between px-3 py-2 text-left text-xs ${
                    idx === activeSearchIdx ? 'bg-(--wd-recess)' : 'hover:bg-slate-800/60'
                  }`}
                >
                  <div className="truncate">
                    <span className="font-medium text-slate-100">{st.name}</span>
                    <span className="ml-1.5 font-mono text-[11px] text-slate-500">{st.code}</span>
                  </div>
                  <div className="shrink-0 tabular-nums">
                    <span className="mr-2 font-medium text-slate-200">{formatPrice(q?.latestPrice)}</span>
                    <span className={getDirectionTextClass(q?.changePct, settings.colorScheme)}>
                      {formatPct(q?.changePct)}
                    </span>
                  </div>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );

  const renderEmbeddedToolbar = () => {
    const stockAttached = !contextSnapshot.removedContextKeys.includes('stock');
    const stratAttached = Boolean(contextSnapshot.activeStrategyName) && !contextSnapshot.removedContextKeys.includes('strategy');

    return (
      <div className="relative z-10 flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-slate-800/60 bg-(--wd-panel) px-4 py-2 xl:flex-nowrap">
        <div className="flex max-w-full shrink-0 items-center gap-0.5 overflow-x-auto whitespace-nowrap">
          {onExitHeroSurface && (
            <button
              type="button"
              onClick={onExitHeroSurface}
              className="wd-pressable mr-1.5 inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>返回</span>
            </button>
          )}
          {navItems.map(({ key, shortLabel, label, icon: Icon, badge }) => {
            const active = activeModule === key;
            return (
              <button
                key={key}
                type="button"
                title={label}
                aria-current={active ? 'page' : undefined}
                onClick={() => setActiveModule(key)}
                className={`wd-pressable relative inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1.5 text-xs ${
                  active
                    ? 'bg-(--wd-ink) font-semibold text-(--wd-panel)'
                    : 'text-(--wd-body) hover:bg-(--wd-hover) hover:text-(--wd-ink)'
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{shortLabel}</span>
                {badge !== undefined && badge > 0 && (
                  <span key={badge} className="wd-badge-pop flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-rose-500 px-1 text-[9px] font-bold text-white">
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex min-w-0 items-center gap-2">
          {!inConversationTab && (
            <div className="hidden min-w-0 items-center gap-1.5 text-[11px] xl:flex" title="同步给当前 DeepSeek 对话的读屏上下文">
              <Eye className="h-3 w-3 text-slate-500" />
              {stockAttached && (
                <span className="inline-flex items-center gap-1 rounded-full border border-(--wd-border-strong) px-1.5 py-0.5 text-slate-300">
                  {contextSnapshot.stockName}
                  <button type="button" onClick={() => removeContextKey('stock')} title="移出读屏" className="text-slate-500 hover:text-slate-200">
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              )}
              {stratAttached && (
                <span className="inline-flex items-center gap-1 rounded-full border border-(--wd-border-strong) px-1.5 py-0.5 text-slate-300">
                  {contextSnapshot.activeStrategyName}
                  <button type="button" onClick={() => removeContextKey('strategy')} title="移出读屏" className="text-slate-500 hover:text-slate-200">
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              )}
              {contextSnapshot.removedContextKeys.length > 0 && (
                <button type="button" onClick={restoreAllContextKeys} className="inline-flex items-center gap-0.5 text-[10px] text-cyan-400">
                  <RotateCcw className="h-2.5 w-2.5" /> 恢复
                </button>
              )}
            </div>
          )}

          {renderSearchBox(true)}
        </div>
      </div>
    );
  };

  const renderPendingProposalsBanner = () => {
    if (pendingHostProposals.length === 0) return null;
    const top = pendingHostProposals[0];
    return (
      <div key={top.id} className="wd-enter-down shrink-0 border-b border-amber-500/35 bg-amber-500/10 px-4 py-2 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-400" />
            <span className="font-semibold text-amber-300">{top.title}</span>
            <span className="truncate text-[11px] text-slate-400">{top.diffLines.join(' · ')}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => dismissHostProposal(top.id)}
              className="wd-pressable rounded-md border border-slate-700/70 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => confirmHostProposal(top.id)}
              className="wd-pressable inline-flex items-center gap-1 rounded-md bg-amber-500 px-2.5 py-0.5 text-[11px] font-semibold text-slate-950 hover:bg-amber-400"
            >
              <Check className="h-3 w-3" /> 确认写入
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div
      className={`wd-root ${settings.theme === 'light' ? 'wd-light' : ''} relative flex ${
        isHarnessEmbedded ? 'h-full w-full' : 'h-screen w-screen'
      } flex-col overflow-hidden bg-(--wd-canvas) text-slate-100`}
    >
      {isHarnessEmbedded ? (
        renderEmbeddedToolbar()
      ) : (
        <header className="relative z-10 flex h-12 shrink-0 items-center justify-between gap-4 whitespace-nowrap border-b border-slate-800/60 bg-(--wd-panel) px-4">
          <div className="flex items-center gap-2">
            <WhaleLogo size="sm" />
            <span className="text-sm font-semibold tracking-wide text-slate-100">鲸盘</span>
            <span className="font-mono text-[11px] text-slate-500">WhaleDesk</span>
          </div>

          {renderSearchBox(false)}

          <div className="flex items-center gap-3">
            <div className="hidden items-center gap-3 text-xs tabular-nums xl:flex">
              <span>
                <span className="text-slate-500">上证</span>{' '}
                <b className={getDirectionTextClass(shIndex.changePct, settings.colorScheme)}>
                  {formatPrice(shIndex.price)} {formatPct(shIndex.changePct)}
                </b>
              </span>
              <span className="h-3 w-px bg-slate-800/80" />
              <span>
                <span className="text-slate-500">创业板</span>{' '}
                <b className={getDirectionTextClass(cybIndex.changePct, settings.colorScheme)}>
                  {formatPct(cybIndex.changePct)}
                </b>
              </span>
            </div>

            <button
              type="button"
              onClick={() => setSidebarOpen(!sidebarOpen)}
              className={`wd-pressable inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium ${
                sidebarOpen
                  ? 'bg-(--wd-raised) text-(--wd-ink)'
                  : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
              }`}
              title={sidebarOpen ? '收起 AI 助手' : '展开 AI 助手'}
            >
              {sidebarOpen ? <PanelRightClose className="wd-enter-fade h-3.5 w-3.5" /> : <PanelRightOpen className="wd-enter-fade h-3.5 w-3.5" />}
              <span className="hidden sm:inline">AI助手</span>
            </button>
          </div>
        </header>
      )}

      {renderPendingProposalsBanner()}

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {!isHarnessEmbedded && (
          <nav className="flex w-[52px] shrink-0 flex-col items-center gap-1 border-r border-slate-800/60 bg-(--wd-panel) py-3 xl:w-40 xl:items-stretch xl:px-2">
            {navItems.map(({ key, label, icon: Icon, badge }) => {
              const active = activeModule === key;
              return (
                <button
                  key={key}
                  type="button"
                  title={label}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => setActiveModule(key)}
                  className={`wd-pressable relative flex min-h-9 items-center justify-center gap-2 whitespace-nowrap rounded-full px-2 py-2 text-xs xl:justify-start ${
                    active
                      ? 'bg-(--wd-ink) font-semibold text-(--wd-panel)'
                      : 'text-(--wd-body) hover:bg-(--wd-hover) hover:text-(--wd-ink)'
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span className="hidden whitespace-nowrap xl:inline">{label}</span>
                  {badge !== undefined && badge > 0 && (
                    <span key={badge} className="wd-badge-pop absolute top-1 right-1 flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-rose-500 px-1 text-[10px] font-bold text-white xl:static xl:ml-auto">
                      {badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        )}

        <main key={activeModule} className="wd-view-enter min-w-0 flex-1 overflow-hidden">
          {activeModule === 'home' && <HomeView />}
          {activeModule === 'market' && <MarketView />}
          {activeModule === 'strategy' && <StrategyView />}
          {activeModule === 'simulation' && <SimulationView />}
          {activeModule === 'settings' && <SettingsView />}
        </main>

        {!isHarnessEmbedded && sidebarOpen && <DeepSeekSidebar />}
      </div>

      {isHarnessEmbedded && inConversationTab && (copilotDock ?? (
        <CopilotDock
          key={hostSessionId ?? 'default-session'}
          hostFeed={hostFeed}
          onSwitchToHostChat={onSwitchToHostChat}
        />
      ))}

      <div
        role="status"
        aria-hidden={toastMessage === null}
        className={`wd-toast ${toastMessage === null ? 'wd-toast-closed' : 'wd-toast-open'} pointer-events-none absolute bottom-4 left-1/2 z-50 rounded-lg border border-slate-700/70 bg-[#0b1220]/95 px-3.5 py-1.5 text-xs font-medium text-slate-100 shadow-md`}
      >
        {toastMessage ?? lastToastText}
      </div>
    </div>
  );
};

export interface WhaleDeskWorkbenchProps extends WhaleDeskShellProps {
  isHarnessEmbedded?: boolean;
  hostTheme?: 'dark' | 'light';
  onSendToHostChat?: (text: string) => boolean | Promise<boolean>;
  onFillHostInput?: (text: string) => boolean;
  enableHostBridge?: boolean;
  subscribeHostCommands?: (handler: (cmd: HostBridgeCommand) => void) => () => void;
  onUnreadBadgeChange?: (count: number) => void;
}

export const WhaleDeskWorkbench: React.FC<WhaleDeskWorkbenchProps> = ({
  isHarnessEmbedded = false,
  hostTheme,
  onSendToHostChat,
  onFillHostInput,
  enableHostBridge = false,
  subscribeHostCommands,
  onUnreadBadgeChange,
  ...shellProps
}) => (
  <WorkbenchProvider
    isHarnessEmbedded={isHarnessEmbedded}
    hostTheme={hostTheme}
    onSendToHostChat={onSendToHostChat}
    onFillHostInput={onFillHostInput}
    enableHostBridge={enableHostBridge}
    subscribeHostCommands={subscribeHostCommands}
    onUnreadBadgeChange={onUnreadBadgeChange}
  >
    <WorkbenchShell {...shellProps} />
  </WorkbenchProvider>
);

export const App: React.FC = () => <WhaleDeskWorkbench />;

export default App;
