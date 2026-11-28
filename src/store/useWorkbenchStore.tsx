import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { STOCK_MAP } from '../data/aSharesData';
import {
  manualQuote,
  executeManualSimBuy,
  executeManualSimSell,
  markRealLedgers,
  scanRealLedgers,
  sanitizeLegacyDemoState,
  shouldAutoScanStrategy,
  type RealQuoteMark,
  type StrategyScanReport,
} from '../engine/realSimulation';
import { clientFrame } from '../data/useQuoteFeed';
import type { BriefingCollectionInput, BriefingScheduleConfig, DailyBriefingEnvelope } from '../data/dailyBriefingTypes';
import { marketCode } from '../data/quoteFeed';
import { STRATEGY_BLOCK_KEYS } from '../types';
import {
  buildInitialAnnotations,
  buildInitialChatMessages,
  buildInitialLedgers,
  buildInitialNotes,
  buildInitialSignals,
  DEFAULT_SETTINGS,
  FULL_A_V4_PREVIOUS_RULES,
  INITIAL_STRATEGIES,
  LEGACY_EARNINGS_TEMPLATE,
  INITIAL_WATCHLISTS,
} from '../data/initialState';
import {
  buildAiBoxAnnotations,
  createArchivedLedgerSnapshot,
  evaluateLedger,
} from '../engine/strategyEngine';
import {
  runDeepSeekTurn,
  type DirectHarnessAction,
  type StrategyDraftSession,
} from '../harness/agentEngine';
import type {
  AdjustMode,
  AppSettings,
  BacktestRangeKey,
  BacktestResult,
  ChatAnchor,
  ChatMessage,
  ChartPeriod,
  DashboardWidgetId,
  KlineAnnotation,
  MainOverlay,
  ModuleKey,
  PendingProposal,
  SignalItem,
  StockDetailTab,
  Strategy,
  StrategyLedger,
  StrategyRules,
  StrategyStatus,
  SubIndicator,
  UserNote,
  WatchlistGroup,
  WorkspaceContextSnapshot,
} from '../types';

const STORAGE_KEY = 'whaledesk_workbench_state_v2';
const API_KEY_SESSION_KEY = 'whaledesk_deepseek_api_key_session';
const CURRENT_SCHEMA_VERSION = 2;

const DEMO_STRATEGY_IDS = new Set(['strat-earnings', 'strat-earnings-sprint']);

interface PersistedState {
  demoSeedPurgedV1: boolean;
  demoSeedPurgedV2: boolean;
  demoStrategiesPurgedV3?: boolean;
  retiredPresetsReviewed?: boolean;
  fullAPoolMigratedV4?: boolean;
  schemaVersion: number;
  watchlists: WatchlistGroup[];
  strategies: Strategy[];
  ledgers: Record<string, StrategyLedger>;
  scanReports?: Record<string, StrategyScanReport>;
  signals: SignalItem[];
  annotationsByStock: Record<string, KlineAnnotation[]>;
  notes: UserNote[];
  settings: Omit<AppSettings, 'deepseekApiKey'>;
}

/** 校验并规范化单条策略规则数值范围，防止非法 0 / 负数破坏引擎 */
export function clampStrategyRules(rules: StrategyRules): StrategyRules {
  const threshold = (value: number | null | undefined, min: number, max: number) =>
    value === undefined ? undefined : typeof value === 'number' && Number.isFinite(value)
      ? Math.max(min, Math.min(max, value)) : null;
  return {
    ...rules,
    poolPreset: rules.poolPreset && ['all_a', 'quality_a', 'bluechip', 'watchlist', 'custom'].includes(rules.poolPreset)
      ? rules.poolPreset : undefined,
    customPoolCodes: Array.isArray(rules.customPoolCodes)
      ? [...new Set(rules.customPoolCodes.filter(code => typeof code === 'string').map(code => code.trim()).filter(marketCode))]
      : undefined,
    disabledBlocks: Array.isArray(rules.disabledBlocks)
      ? STRATEGY_BLOCK_KEYS.filter(key => rules.disabledBlocks!.includes(key)) : undefined,
    minProfitGrowthPct: threshold(rules.minProfitGrowthPct, -100, 1000),
    minRevenueGrowthPct: threshold(rules.minRevenueGrowthPct, -100, 1000),
    minDividendYieldPct: threshold(rules.minDividendYieldPct, 0, 100),
    minConsensusGrowthPct: threshold(rules.minConsensusGrowthPct, -1000, 10000),
    minRoePct: threshold(rules.minRoePct, -50, 100),
    stopLossPct: Math.max(1, Math.min(50, Number(rules.stopLossPct) || 5)),
    initialCapital: Math.max(10000, Math.min(100_000_000, Number(rules.initialCapital) || 100000)),
    positionSizePct: Math.max(5, Math.min(100, Number(rules.positionSizePct) || 20)),
    maxPositions: Math.max(1, Math.min(20, Math.round(Number(rules.maxPositions) || 5))),
    boxLookbackDays:
      rules.boxLookbackDays !== undefined
        ? Math.max(5, Math.min(180, Math.round(Number(rules.boxLookbackDays) || 50)))
        : undefined,
    maxBoxAmplitudePct:
      rules.maxBoxAmplitudePct !== undefined
        ? Math.max(2, Math.min(60, Number(rules.maxBoxAmplitudePct) || 15))
        : undefined,
    minDrawdownFrom2YHighPct:
      rules.minDrawdownFrom2YHighPct !== undefined
        ? Math.max(0, Math.min(90, Number.isFinite(Number(rules.minDrawdownFrom2YHighPct)) ? Number(rules.minDrawdownFrom2YHighPct) : 30))
        : undefined,
    breakoutVolumeRatio:
      rules.breakoutVolumeRatio !== undefined
        ? Math.max(0.5, Math.min(8, Number(rules.breakoutVolumeRatio) || 1.5))
        : undefined,
    holdingTradingDays:
      rules.holdingTradingDays !== undefined
        ? Math.max(1, Math.min(250, Math.round(Number(rules.holdingTradingDays) || 20)))
        : undefined,
    minSurprisePct:
      rules.minSurprisePct !== undefined
        ? Math.max(1, Math.min(200, Number(rules.minSurprisePct) || 15))
        : undefined,
    takeProfitTriggerPct:
      rules.takeProfitTriggerPct !== undefined
        ? Math.max(5, Math.min(300, Number(rules.takeProfitTriggerPct) || 20))
        : undefined,
    takeProfitDrawdownPct:
      rules.takeProfitDrawdownPct !== undefined
        ? Math.max(1, Math.min(50, Number(rules.takeProfitDrawdownPct) || 5))
        : undefined,
  };
}

function loadSessionApiKey(): string {
  try {
    return sessionStorage.getItem(API_KEY_SESSION_KEY) ?? '';
  } catch {
    return '';
  }
}

function migrateFullAPoolV4(state: Partial<PersistedState>): Partial<PersistedState> {
  if (state.fullAPoolMigratedV4) return state;
  if (!Array.isArray(state.strategies)) return { ...state, fullAPoolMigratedV4: true };
  const previousRules: Partial<Record<string, StrategyRules>> = FULL_A_V4_PREVIOUS_RULES;
  const strategies = state.strategies.map(strategy => {
    if (strategy.version !== 1 || strategy.kind !== 'box_breakout' || !strategy.rules) return strategy;
    const previous = previousRules[strategy.id];
    const preset = INITIAL_STRATEGIES.find(s => s.id === strategy.id);
    if (!previous || !preset) return strategy;

    const saved = { poolPreset: previous.poolPreset, ...strategy.rules };
    const keys = Object.keys(previous) as (keyof StrategyRules)[];
    if (Object.keys(saved).length !== keys.length || !keys.every(key => {
      const value = previous[key];
      const actual = saved[key];
      return Array.isArray(value)
        ? Array.isArray(actual) && value.length === actual.length && value.every((item, i) => item === actual[i])
        : actual === value;
    })) return strategy;

    const [initial, ...history] = strategy.versionHistory ?? [];
    const [updatedInitial] = preset.versionHistory;
    return {
      ...strategy,
      rules: preset.rules,
      rawIdea: preset.rawIdea,
      versionHistory: [{ ...(initial ?? updatedInitial), summary: updatedInitial.summary, rules: updatedInitial.rules }, ...history],
    };
  });
  return { ...state, fullAPoolMigratedV4: true, strategies };
}

function loadPersisted(): (Partial<PersistedState> & { deferPersistence?: boolean }) | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedState> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== CURRENT_SCHEMA_VERSION) {
      return null;
    }
    if (parsed.retiredPresetsReviewed) return migrateFullAPoolV4(parsed);
    const state = sanitizeLegacyDemoState(parsed);
    if (!parsed.demoSeedPurgedV2 || parsed.strategies?.some(s => DEMO_STRATEGY_IDS.has(s.id)) ||
        parsed.watchlists?.some(w => w.id === 'grp-earnings') ||
        [...DEMO_STRATEGY_IDS].some(id => parsed.ledgers?.[id] || parsed.signals?.some(sig => sig.strategyId === id))) {
      try {
        const key = STORAGE_KEY + '_before_preset_cleanup';
        if (localStorage.getItem(key) === null) localStorage.setItem(key, raw);
      } catch {
        return { ...parsed, deferPersistence: true };
      }
    }
    const strategies = [...(state.strategies ?? [])];
    const retired = new Set<string>();
    for (const id of DEMO_STRATEGY_IDS) {
      const index = strategies.findIndex(s => s.id === id);
      const strategy = strategies[index];
      if (strategy && strategy.kind !== 'earnings_surprise') continue;
      const ledger = state.ledgers?.[id];
      const history = ledger?.orders.length || ledger?.positions.length ||
        state.signals?.some(sig => sig.strategyId === id && (sig.note || sig.realFollowed));
      const modified = strategy && (strategy.version > 1 || strategy.status !== 'running' ||
        id === LEGACY_EARNINGS_TEMPLATE.id && (strategy.name !== LEGACY_EARNINGS_TEMPLATE.name ||
          strategy.rawIdea !== LEGACY_EARNINGS_TEMPLATE.rawIdea ||
          JSON.stringify(strategy.dashboardWidgets) !== JSON.stringify(LEGACY_EARNINGS_TEMPLATE.dashboardWidgets) ||
          JSON.stringify(strategy.rules) !== JSON.stringify(LEGACY_EARNINGS_TEMPLATE.rules)));
      if (modified) continue;
      if (history) {
        const archived: Strategy = { ...(strategy ?? LEGACY_EARNINGS_TEMPLATE), id, status: 'archived',
          name: `历史模拟账本（${id === 'strat-earnings' ? '年报' : '短线'}）`, rawIdea: '保留历史成交与复盘记录' };
        if (index >= 0) strategies[index] = archived;
        else strategies.push(archived);
      } else retired.add(id);
    }
    const watchlists = state.watchlists?.flatMap(w => {
      if (w.id !== 'grp-earnings' && !(w.kind === 'strategy' && w.strategyId && retired.has(w.strategyId))) return [w];
      if (w.id === 'grp-earnings' && w.name === '年报超预期池' && w.kind === 'strategy' &&
          w.stockCodes.join(',') === '600660,300760,600690,600309,300308,603195' && w.pinnedCodes.join(',') === '600660') return [];
      return [{ ...w, kind: 'manual' as const, strategyId: undefined }];
    });
    return migrateFullAPoolV4({
      ...state, demoStrategiesPurgedV3: true, retiredPresetsReviewed: true, watchlists,
      strategies: strategies.filter(s => !retired.has(s.id)),
      ledgers: state.ledgers && Object.fromEntries(Object.entries(state.ledgers).filter(([id]) => !retired.has(id))),
      signals: state.signals?.filter(sig => !retired.has(sig.strategyId)),
      scanReports: state.scanReports && Object.fromEntries(Object.entries(state.scanReports).filter(([id]) => !retired.has(id))),
    });
  } catch {
    return null;
  }
}

async function simulationPost<T>(action: 'mark' | 'scan', body: unknown): Promise<T> {
  const response = await fetch('/whaledesk-api/simulation/' + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw Error(result.error || '真实行情服务暂不可用');
  if (action === 'mark' && !result.ok) throw Error(result.error || '盯市暂不可用');
  return result as T;
}

export interface HostBridgeCommand {
  id: string;
  silent?: boolean;
  kind: 'direct_action' | 'proposal' | 'apply_confirmed_proposal' | 'briefing_updated';
  directAction?: DirectHarnessAction;
  proposal?: PendingProposal;
  summary?: string;
}

/** 跨 DeepSeek 原生视图 Tab（对话 ↔ 鲸盘）切换时保留页面现场，避免切回重置 */
interface UiSessionMemory {
  activeModule: ModuleKey;
  selectedStockCode: string;
  period: ChartPeriod;
  adjustMode: AdjustMode;
  mainOverlays: MainOverlay[];
  subIndicator: SubIndicator;
  stockDetailTab: StockDetailTab;
  highlightedFiling: { filingId: string; paragraphId: string } | null;
  focusedKlineDate: string | null;
  activeStrategyId?: string;
  strategySubTab: 'dashboard' | 'card' | 'screen' | 'backtest';
  activeWatchlistId?: string;
  pendingHostProposals: PendingProposal[];
}

const uiSessionMemory: UiSessionMemory = {
  activeModule: 'home',
  selectedStockCode: '600011',
  period: 'day',
  adjustMode: 'qfq',
  mainOverlays: ['MA'],
  subIndicator: 'VOL',
  stockDetailTab: 'financial',
  highlightedFiling: null,
  focusedKlineDate: null,
  strategySubTab: 'dashboard',
  pendingHostProposals: [],
};

export interface WorkbenchContextValue {
  // 导航与选中态
  activeModule: ModuleKey;
  setActiveModule: (m: ModuleKey) => void;
  selectedStockCode: string;
  selectStock: (code: string, opts?: { switchToMarket?: boolean; period?: ChartPeriod; detailTab?: StockDetailTab }) => void;
  period: ChartPeriod;
  setPeriod: (p: ChartPeriod) => void;
  adjustMode: AdjustMode;
  setAdjustMode: (m: AdjustMode) => void;
  mainOverlays: MainOverlay[];
  toggleMainOverlay: (o: MainOverlay) => void;
  setMainOverlays: (o: MainOverlay[]) => void;
  subIndicator: SubIndicator;
  setSubIndicator: (s: SubIndicator) => void;
  stockDetailTab: StockDetailTab;
  setStockDetailTab: (t: StockDetailTab) => void;
  highlightedFiling: { filingId: string; paragraphId: string } | null;
  locateFilingParagraph: (stockCode: string, filingId: string, paragraphId: string) => void;
  focusedKlineDate: string | null;
  locateKlineDate: (stockCode: string, date: string) => void;
  selectedRange: { startDate: string; endDate: string; barsCount: number } | undefined;
  setSelectedRange: (r: { startDate: string; endDate: string; barsCount: number } | undefined) => void;

  // 标注图层
  showAnnotations: boolean;
  setShowAnnotations: (v: boolean) => void;
  annotationsByStock: Record<string, KlineAnnotation[]>;
  addAnnotationsForStock: (stockCode: string, anns: KlineAnnotation[]) => void;
  updateBoxAnnotationPrice: (stockCode: string, annId: string, edge: 'upper' | 'lower', nextPrice: number) => void;
  clearAnnotationsForStock: (stockCode: string) => void;

  // 自选分组（完整管理与拖拽排序）
  watchlists: WatchlistGroup[];
  activeWatchlistId: string;
  setActiveWatchlistId: (id: string) => void;
  togglePinInWatchlist: (groupId: string, stockCode: string) => void;
  addStockToWatchlist: (groupId: string, stockCode: string) => void;
  removeStockFromWatchlist: (groupId: string, stockCode: string) => void;
  reorderWatchlistStock: (groupId: string, fromIndex: number, toIndex: number) => void;
  createWatchlistGroup: (name: string, stockCodes?: string[]) => void;
  renameWatchlistGroup: (groupId: string, nextName: string) => void;
  deleteWatchlistGroup: (groupId: string) => void;

  // 策略工坊与回测
  strategies: Strategy[];
  activeStrategyId: string;
  setActiveStrategyId: (id: string) => void;
  strategySubTab: 'dashboard' | 'card' | 'screen' | 'backtest';
  setStrategySubTab: (t: 'dashboard' | 'card' | 'screen' | 'backtest') => void;
  backtestRangeByStrategy: Record<string, BacktestRangeKey>;
  backtestResults: Record<string, BacktestResult>;
  previousBacktestResults: Record<string, BacktestResult>;
  backtestRunStatus: Record<string,{loading:boolean;error?:string}>;
  runBacktestForStrategy: (strategyId: string, rangeKey: BacktestRangeKey, codes:string[],allowPriceOnly:boolean) => Promise<void>;
  updateStrategyRules: (
    strategyId: string,
    patch: Partial<StrategyRules>,
    summary: string,
    resetLedger?: boolean,
  ) => void;
  setStrategyStatus: (strategyId: string, status: StrategyStatus) => void;
  reorderStrategyWidgets: (strategyId: string, widgets: DashboardWidgetId[]) => void;
  triggerStrategyScan: (strategyId: string) => Promise<void>;
  triggerScanAllRunning: () => Promise<void>;
  manualSimBuy: (strategyId: string, query: string, shares?: number) => Promise<boolean>;
  manualSimSell: (strategyId: string, stockCode: string) => Promise<boolean>;
  ledgerQuotes: Record<string, RealQuoteMark>;
  scanReports: Record<string, StrategyScanReport>;
  isScanningLedgers: boolean;

  // 模拟盘与信号中心
  ledgers: Record<string, StrategyLedger>;
  signals: SignalItem[];
  unreadSignalsCount: number;
  markSignalRead: (signalId: string) => void;
  markAllSignalsRead: () => void;
  toggleRealFollowOnSignal: (signalId: string) => void;
  toggleRealFollowOnPosition: (strategyId: string, stockCode: string) => void;
  updatePositionRealCost: (strategyId: string, stockCode: string, realCostPrice: number | undefined) => void;
  updateOrderNote: (strategyId: string, orderId: string, note: string) => void;
  updateSignalNote: (signalId: string, note: string) => void;
  navigateToSignalEvidence: (sig: SignalItem) => void;

  // 个人复盘笔记
  notes: UserNote[];
  addUserNote: (stockCode: string, content: string) => void;
  editUserNote: (noteId: string, content: string) => void;
  deleteUserNote: (noteId: string) => void;

  // DeepSeek Harness 协同侧栏
  sidebarOpen: boolean;
  setSidebarOpen: (v: boolean) => void;
  chatDraftText: string;
  setChatDraftText: (text: string) => void;
  focusChatWithTemplate: (template: string) => void;
  chatMessages: ChatMessage[];
  clearChatMessages: () => void;
  isAgentThinking: boolean;
  contextSnapshot: WorkspaceContextSnapshot;
  removeContextKey: (key: string) => void;
  restoreAllContextKeys: () => void;
  sendChatMessage: (text: string) => Promise<void>;
  confirmProposal: (messageId: string) => void;
  cancelProposal: (messageId: string) => void;
  executeChatAnchor: (anchor: ChatAnchor) => void;

  // 原生 DeepSeek Harness 插件桥接（可选）
  isHarnessEmbedded: boolean;
  briefingRevision: number;
  briefingInput: BriefingCollectionInput;
  sendToHostChat?: (text: string, target?: 'current') => boolean | Promise<boolean>;
  pendingHostProposals: PendingProposal[];
  confirmHostProposal: (proposalId: string) => void;
  dismissHostProposal: (proposalId: string) => void;

  // 设置与 Toast
  settings: AppSettings;
  updateSettings: (patch: Partial<AppSettings>) => void;
  resetDemoData: () => void;
  toastMessage: string | null;
  showToast: (msg: string) => void;
}

const WorkbenchContext = createContext<WorkbenchContextValue | null>(null);

interface WorkbenchProviderProps {
  children: React.ReactNode;
  isHarnessEmbedded?: boolean;
  hostTheme?: 'dark' | 'light';
  onSendToHostChat?: (text: string, target?: 'current') => boolean | Promise<boolean>;
  onFillHostInput?: (text: string) => boolean;
  enableHostBridge?: boolean;
  subscribeHostCommands?: (handler: (cmd: HostBridgeCommand) => void) => () => void;
  onUnreadBadgeChange?: (count: number) => void;
}

export const WorkbenchProvider: React.FC<WorkbenchProviderProps> = ({
  children,
  isHarnessEmbedded = false,
  hostTheme,
  onSendToHostChat,
  onFillHostInput,
  enableHostBridge = false,
  subscribeHostCommands,
  onUnreadBadgeChange,
}) => {
  const persisted = useMemo(() => loadPersisted(), []);

  const [activeModule, setActiveModule] = useState<ModuleKey>(() =>
    isHarnessEmbedded ? uiSessionMemory.activeModule : 'home',
  );
  const [selectedStockCode, setSelectedStockCode] = useState<string>(() =>
    isHarnessEmbedded ? uiSessionMemory.selectedStockCode : '600011',
  );
  const [period, setPeriodRaw] = useState<ChartPeriod>(() =>
    isHarnessEmbedded ? uiSessionMemory.period : 'day',
  );
  const [adjustMode, setAdjustMode] = useState<AdjustMode>(() =>
    isHarnessEmbedded ? uiSessionMemory.adjustMode : 'qfq',
  );
  const [mainOverlays, setMainOverlays] = useState<MainOverlay[]>(() =>
    isHarnessEmbedded ? uiSessionMemory.mainOverlays : ['MA'],
  );
  const [subIndicator, setSubIndicator] = useState<SubIndicator>(() =>
    isHarnessEmbedded ? uiSessionMemory.subIndicator : 'VOL',
  );
  const [stockDetailTab, setStockDetailTab] = useState<StockDetailTab>(() =>
    isHarnessEmbedded ? uiSessionMemory.stockDetailTab : 'financial',
  );
  const [highlightedFiling, setHighlightedFiling] = useState<{ filingId: string; paragraphId: string } | null>(() =>
    isHarnessEmbedded ? uiSessionMemory.highlightedFiling : null,
  );
  const [focusedKlineDate, setFocusedKlineDate] = useState<string | null>(() =>
    isHarnessEmbedded ? uiSessionMemory.focusedKlineDate : null,
  );
  const [selectedRange, setSelectedRange] = useState<{ startDate: string; endDate: string; barsCount: number } | undefined>(
    undefined,
  );
  const [showAnnotations, setShowAnnotations] = useState<boolean>(true);
  const [pendingHostProposals, setPendingHostProposals] = useState<PendingProposal[]>(() =>
    isHarnessEmbedded ? uiSessionMemory.pendingHostProposals : [],
  );

  const [watchlists, setWatchlists] = useState<WatchlistGroup[]>(() => {
    if (Array.isArray(persisted?.watchlists) && persisted.watchlists.length > 0) {
      return persisted.watchlists;
    }
    return INITIAL_WATCHLISTS;
  });
  const [activeWatchlistId, setActiveWatchlistId] = useState<string>(
    () =>
      (isHarnessEmbedded && uiSessionMemory.activeWatchlistId) ||
      (Array.isArray(persisted?.watchlists) && persisted.watchlists.find((w) => w.id !== 'grp-earnings')?.id) ||
      INITIAL_WATCHLISTS[0].id,
  );

  const [strategies, setStrategies] = useState<Strategy[]>(() => {
    if (Array.isArray(persisted?.strategies) && persisted.strategies.length > 0) {
      const base = persisted.strategies;
      const existingIds = new Set(base.map((s) => s.id));
      const missingPresets = INITIAL_STRATEGIES.filter((s) => !existingIds.has(s.id));
      const merged = missingPresets.length > 0 ? [...base, ...missingPresets] : base;
      return merged.length > 0 ? merged : INITIAL_STRATEGIES;
    }
    return INITIAL_STRATEGIES;
  });
  const [activeStrategyId, setActiveStrategyId] = useState<string>(
    () =>
      (isHarnessEmbedded && uiSessionMemory.activeStrategyId && !DEMO_STRATEGY_IDS.has(uiSessionMemory.activeStrategyId)
        ? uiSessionMemory.activeStrategyId
        : undefined) ||
      (Array.isArray(persisted?.strategies) && persisted.strategies.find((s) => !DEMO_STRATEGY_IDS.has(s.id))?.id) ||
      INITIAL_STRATEGIES[0].id,
  );
  const [strategySubTab, setStrategySubTab] = useState<'dashboard' | 'card' | 'screen' | 'backtest'>(() =>
    isHarnessEmbedded ? uiSessionMemory.strategySubTab : 'dashboard',
  );
  const [backtestRangeByStrategy, setBacktestRangeByStrategy] = useState<Record<string, BacktestRangeKey>>({});
  const [backtestResults, setBacktestResults] = useState<Record<string, BacktestResult>>({});
  const [backtestRunStatus,setBacktestRunStatus]=useState<Record<string,{loading:boolean;error?:string}>>({});
  const activeBacktests=useRef(new Set<string>());
  const resetEpochRef = useRef(0);
  const [previousBacktestResults, setPreviousBacktestResults] = useState<Record<string, BacktestResult>>({});

  const [ledgerQuotes, setLedgerQuotes] = useState<Record<string, RealQuoteMark>>({});
  const [scanReports, setScanReports] = useState<Record<string, StrategyScanReport>>(() =>
    persisted?.scanReports && typeof persisted.scanReports === 'object' ? persisted.scanReports : {},
  );
  const [isScanningLedgers, setIsScanningLedgers] = useState(false);
  const scanLock = useRef(false);
  const manualOrders = useRef(new Set<string>());
  const marketGeneration = useRef(0);
  const [ledgers, setLedgers] = useState<Record<string, StrategyLedger>>(() => {
    const defaults = buildInitialLedgers();
    if (persisted?.ledgers && Object.keys(persisted.ledgers).length > 0) {
      return { ...defaults, ...persisted.ledgers };
    }
    return defaults;
  });
  const [signals, setSignals] = useState<SignalItem[]>(() =>
    Array.isArray(persisted?.signals) ? persisted.signals : buildInitialSignals(),
  );
  const [briefingRevision, setBriefingRevision] = useState(0);
  const briefingInput = useMemo<BriefingCollectionInput>(() => ({
    watchlistCodes: [...new Set(watchlists.flatMap(w => w.stockCodes).filter(c => /^\d{6}$/.test(c)))].slice(0, 12),
    strategies: strategies.filter(s => s.status === 'running').map(s => ({ ...s, versionHistory: [] })),
    positions: Object.values(ledgers).flatMap(ledger => {
      const strategy = strategies.find(s => s.id === ledger.strategyId);
      return ledger.positions.map(p => {
        const maxHoldDays = strategy?.rules.holdingTradingDays ?? null;
        const holdDays = maxHoldDays !== null && p.targetSellDaysLeft !== undefined
          ? Math.max(0, maxHoldDays - p.targetSellDaysLeft)
          : ledger.equityHistory.filter(day => day.date > p.buyDate).length;
        return { strategyId: ledger.strategyId, strategyName: strategy?.name ?? ledger.strategyId,
          stockCode: p.stockCode, stockName: p.stockName, avgCost: p.buyPrice, buyDate: p.buyDate,
          holdDays, maxHoldDays, realFollowed: p.realFollowed,
          stopLossPct: p.stopLossPrice > 0 && p.buyPrice > 0
            ? +((1 - p.stopLossPrice / p.buyPrice) * 100).toFixed(2) : strategy?.rules.stopLossPct ?? null };
      });
    }),
  }), [watchlists, strategies, ledgers]);
  const [annotationsByStock, setAnnotationsByStock] = useState<Record<string, KlineAnnotation[]>>(
    () => persisted?.annotationsByStock ?? buildInitialAnnotations(),
  );
  const [notes, setNotes] = useState<UserNote[]>(() =>
    Array.isArray(persisted?.notes) ? persisted.notes : buildInitialNotes(),
  );
  const [settings, setSettings] = useState<AppSettings>(() => ({
    ...DEFAULT_SETTINGS,
    ...(persisted?.settings ?? {}),
    ...(isHarnessEmbedded && hostTheme ? { theme: hostTheme } : {}),
    deepseekApiKey: loadSessionApiKey(),
  }));

  // 宿主主题变化时同步更新鲸盘外观（自动跟随 DeepSeek Harness 浅/深色）
  useEffect(() => {
    if (!isHarnessEmbedded || !hostTheme) return;
    setSettings((prev) => (prev.theme === hostTheme ? prev : { ...prev, theme: hostTheme }));
  }, [isHarnessEmbedded, hostTheme]);

  // 跨 DeepSeek 原生视图 Tab 切换时记忆当前页面现场
  useEffect(() => {
    if (!isHarnessEmbedded) return;
    uiSessionMemory.activeModule = activeModule;
    uiSessionMemory.selectedStockCode = selectedStockCode;
    uiSessionMemory.period = period;
    uiSessionMemory.adjustMode = adjustMode;
    uiSessionMemory.mainOverlays = mainOverlays;
    uiSessionMemory.subIndicator = subIndicator;
    uiSessionMemory.stockDetailTab = stockDetailTab;
    uiSessionMemory.highlightedFiling = highlightedFiling;
    uiSessionMemory.focusedKlineDate = focusedKlineDate;
    uiSessionMemory.activeStrategyId = activeStrategyId;
    uiSessionMemory.strategySubTab = strategySubTab;
    uiSessionMemory.activeWatchlistId = activeWatchlistId;
    uiSessionMemory.pendingHostProposals = pendingHostProposals;
  }, [
    isHarnessEmbedded,
    activeModule,
    selectedStockCode,
    period,
    adjustMode,
    mainOverlays,
    subIndicator,
    stockDetailTab,
    highlightedFiling,
    focusedKlineDate,
    activeStrategyId,
    strategySubTab,
    activeWatchlistId,
    pendingHostProposals,
  ]);

  const [sidebarOpen, setSidebarOpen] = useState(() =>
    !isHarnessEmbedded && (typeof window === 'undefined' || window.innerWidth >= 900));
  const [chatDraftText, setChatDraftText] = useState<string>('');
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>(() => buildInitialChatMessages());
  const [isAgentThinking, setIsAgentThinking] = useState<boolean>(false);
  const [draftSession, setDraftSession] = useState<StrategyDraftSession | null>(null);
  const [removedContextKeys, setRemovedContextKeys] = useState<string[]>([]);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  // 并发锁、定时器与最新状态快照 Ref（彻底杜绝 Stale Closure 与并发竞态）
  const toastTimerRef = useRef<number | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const stateRef = useRef({ watchlists, strategies, ledgers, signals, settings, draftSession, chatMessages, backtestResults, ledgerQuotes });
  stateRef.current = { watchlists, strategies, ledgers, signals, settings, draftSession, chatMessages, backtestResults, ledgerQuotes };

  const toggleMainOverlay = useCallback((ov: MainOverlay) => {
    setMainOverlays((prev) => (prev.includes(ov) ? prev.filter((item) => item !== ov) : [...prev, ov]));
  }, []);

  const showToast = useCallback((msg: string) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    setToastMessage(msg);
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
      toastTimerRef.current = null;
    }, 3400);
  }, []);

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  // 切换周期自动清空历史框选，避免残留错位
  const setPeriod = useCallback((p: ChartPeriod) => {
    setPeriodRaw(p);
    setSelectedRange(undefined);
  }, []);

  // 仅独立页面模式才写入 documentElement 主题类，嵌入 DeepSeek Harness 时绝不污染宿主 HTML 根节点！
  useEffect(() => {
    if (isHarnessEmbedded) return;
    if (settings.theme === 'light') {
      document.documentElement.classList.add('light');
    } else {
      document.documentElement.classList.remove('light');
    }
  }, [settings.theme, isHarnessEmbedded]);

  // 持久化（不含 API Key 明文）
  useEffect(() => {
    if (persisted?.deferPersistence) {
      showToast('本机存储空间不足，旧账本已保留。本次更改暂无法保存。');
      return;
    }
    try {
      const { deepseekApiKey: _omit, ...safeSettings } = settings;
      const data: PersistedState = {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        demoSeedPurgedV1: true,
        demoSeedPurgedV2: true,
        demoStrategiesPurgedV3: true,
        retiredPresetsReviewed: true,
        fullAPoolMigratedV4: true,
        watchlists,
        strategies,
        ledgers,
        scanReports,
        signals,
        annotationsByStock,
        notes,
        settings: safeSettings,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch {
      // 忽略配额限制
    }
  }, [watchlists, strategies, ledgers, scanReports, signals, annotationsByStock, notes, settings, persisted, showToast]);

  // API Key 独立保存于 sessionStorage
  useEffect(() => {
    try {
      if (settings.deepseekApiKey.trim()) {
        sessionStorage.setItem(API_KEY_SESSION_KEY, settings.deepseekApiKey.trim());
      } else {
        sessionStorage.removeItem(API_KEY_SESSION_KEY);
      }
    } catch {
      // ignore
    }
  }, [settings.deepseekApiKey]);

  const selectStock = useCallback(
    (code: string, opts?: { switchToMarket?: boolean; period?: ChartPeriod; detailTab?: StockDetailTab }) => {
      if (!STOCK_MAP[code] && !marketCode(code)) return;
      setSelectedStockCode(code);
      setSelectedRange(undefined);
      setFocusedKlineDate(null);
      if (opts?.period) setPeriodRaw(opts.period);
      if (opts?.detailTab) setStockDetailTab(opts.detailTab);
      if (opts?.switchToMarket !== false) setActiveModule('market');
    },
    [],
  );

  const locateFilingParagraph = useCallback((stockCode: string, filingId: string, paragraphId: string) => {
    if (!/^\d{6}$/.test(stockCode)) return;
    setSelectedStockCode(stockCode);
    setActiveModule('market');
    setStockDetailTab('filings');
    setHighlightedFiling({ filingId, paragraphId });
    showToast('已打开该证券的巨潮公告列表');
  }, [showToast]);

  const locateKlineDate = useCallback((stockCode: string, date: string) => {
    if (!marketCode(stockCode)) return;
    setSelectedStockCode(stockCode);
    setPeriodRaw('day');
    setActiveModule('market');
    setFocusedKlineDate(date);
    showToast(`已聚焦 ${(STOCK_MAP[stockCode]?.name ?? stockCode)} ${date} K 线`);
  }, [showToast]);

  const addAnnotationsForStock = useCallback((stockCode: string, anns: KlineAnnotation[]) => {
    setShowAnnotations(true);
    setAnnotationsByStock((prev) => {
      const existing = prev[stockCode] ?? [];
      const incomingIds = new Set(anns.map((a) => a.id));
      const filtered = existing.filter((e) => !incomingIds.has(e.id));
      return { ...prev, [stockCode]: [...filtered, ...anns] };
    });
  }, []);

  const updateBoxAnnotationPrice = useCallback(
    (stockCode: string, annId: string, edge: 'upper' | 'lower', nextPrice: number) => {
      const safePrice = Math.max(0.01, Number(nextPrice.toFixed(2)));
      setAnnotationsByStock((prev) => {
        const list = prev[stockCode] ?? [];
        const updated = list.map((ann) => {
          if (ann.id !== annId || ann.kind !== 'box') return ann;
          const upper = edge === 'upper' ? Math.max(safePrice, (ann.lowerPrice ?? 0.01) + 0.05) : ann.upperPrice ?? safePrice;
          const lower = edge === 'lower' ? Math.min(safePrice, upper - 0.05) : ann.lowerPrice ?? safePrice;
          const safeLower = Math.max(0.01, lower);
          const amp = Number((((upper - safeLower) / safeLower) * 100).toFixed(2));
          return {
            ...ann,
            upperPrice: Number(upper.toFixed(2)),
            lowerPrice: Number(safeLower.toFixed(2)),
            amplitudePct: amp,
            label: `AI 横盘箱体（手动微调 · 振幅 ${amp}%）`,
            source: 'user' as const,
          };
        });
        return { ...prev, [stockCode]: updated };
      });
    },
    [],
  );

  const clearAnnotationsForStock = useCallback(
    (stockCode: string) => {
      setAnnotationsByStock((prev) => ({ ...prev, [stockCode]: [] }));
      showToast('已清空当前股票的 AI 标注图层');
    },
    [showToast],
  );

  // 自选分组完整管理（含置顶、增删、拖拽排序、手动分组新建/重命名/删除）
  const togglePinInWatchlist = useCallback((groupId: string, stockCode: string) => {
    setWatchlists((prev) =>
      prev.map((g) => {
        if (g.id !== groupId) return g;
        const pinned = g.pinnedCodes.includes(stockCode)
          ? g.pinnedCodes.filter((c) => c !== stockCode)
          : [stockCode, ...g.pinnedCodes];
        return { ...g, pinnedCodes: pinned };
      }),
    );
  }, []);

  const addStockToWatchlist = useCallback(
    (groupId: string, stockCode: string) => {
      if (!marketCode(stockCode)) return;
      setWatchlists((prev) =>
        prev.map((g) => {
          if (g.id !== groupId) return g;
          if (g.stockCodes.includes(stockCode)) return g;
          return { ...g, stockCodes: [stockCode, ...g.stockCodes] };
        }),
      );
      showToast(`已将 ${(STOCK_MAP[stockCode]?.name ?? stockCode)} 加入自选分组`);
    },
    [showToast],
  );

  const removeStockFromWatchlist = useCallback((groupId: string, stockCode: string) => {
    setWatchlists((prev) =>
      prev.map((g) => {
        if (g.id !== groupId) return g;
        return {
          ...g,
          stockCodes: g.stockCodes.filter((c) => c !== stockCode),
          pinnedCodes: g.pinnedCodes.filter((c) => c !== stockCode),
        };
      }),
    );
  }, []);

  const reorderWatchlistStock = useCallback((groupId: string, fromIndex: number, toIndex: number) => {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) return;
    setWatchlists((prev) =>
      prev.map((g) => {
        if (g.id !== groupId) return g;
        // 按界面展示顺序（置顶在前）构建数组，跨区拖拽时同步调整置顶归属，彻底杜绝弹回！
        const pinned = g.pinnedCodes.filter((c) => g.stockCodes.includes(c));
        const others = g.stockCodes.filter((c) => !g.pinnedCodes.includes(c));
        const sorted = [...pinned, ...others];
        if (fromIndex >= sorted.length || toIndex >= sorted.length) return g;

        const pinnedCount = pinned.length;
        const wasPinned = fromIndex < pinnedCount;
        const [moved] = sorted.splice(fromIndex, 1);
        sorted.splice(toIndex, 0, moved);

        const nextPinnedSet = new Set(pinned);
        if (!wasPinned && toIndex < pinnedCount) {
          nextPinnedSet.add(moved);
        } else if (wasPinned && toIndex >= pinnedCount) {
          nextPinnedSet.delete(moved);
        }

        return {
          ...g,
          stockCodes: sorted,
          pinnedCodes: sorted.filter((c) => nextPinnedSet.has(c)),
        };
      }),
    );
  }, []);

  const createWatchlistGroup = useCallback(
    (name: string, stockCodes: string[] = []) => {
      const clean = name.trim();
      if (!clean) return;
      const id = `grp-manual-${Date.now()}`;
      setWatchlists((prev) => [
        ...prev,
        { id, name: clean, kind: 'manual', stockCodes, pinnedCodes: [] },
      ]);
      setActiveWatchlistId(id);
      showToast(`已新建自选分组「${clean}」`);
    },
    [showToast],
  );

  const renameWatchlistGroup = useCallback(
    (groupId: string, nextName: string) => {
      const clean = nextName.trim();
      if (!clean) return;
      setWatchlists((prev) => prev.map((g) => (g.id === groupId ? { ...g, name: clean } : g)));
      showToast(`分组已重命名为「${clean}」`);
    },
    [showToast],
  );

  const deleteWatchlistGroup = useCallback(
    (groupId: string) => {
      const current = stateRef.current.watchlists;
      if (current.length <= 1) return;
      const next = current.filter((g) => g.id !== groupId);
      setWatchlists(next);
      if (activeWatchlistId === groupId && next[0]) {
        setActiveWatchlistId(next[0].id);
      }
      showToast('已删除自选分组');
    },
    [activeWatchlistId, showToast],
  );

  // 策略工坊与回测
  const runBacktestForStrategy = useCallback(
    async (strategyId:string,rangeKey:BacktestRangeKey,codes:string[],allowPriceOnly:boolean):Promise<void>=>{
      const strat=stateRef.current.strategies.find(s=>s.id===strategyId);
      if(!strat||activeBacktests.current.has(strategyId))return;
      const requestEpoch = resetEpochRef.current;
      activeBacktests.current.add(strategyId);
      setBacktestRunStatus(prev=>({...prev,[strategyId]:{loading:true}}));
      setBacktestRangeByStrategy(prev=>({...prev,[strategyId]:rangeKey}));
      setBacktestResults(prev=>{const next={...prev};delete next[strategyId];return next;});
      try{
        const {id,name,version,kind,rules}=strat;
        const res=await fetch('/whaledesk-api/backtests/daily',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({codes,rangeKey,strategy:{id,name,version,kind,rules},allowPriceOnly,enableFees:stateRef.current.settings.enableFees}),
          signal:AbortSignal.timeout(20000)});
        if(!res.headers.get('content-type')?.includes('application/json'))throw Error('请在 DeepSeek Harness 里运行真实回测');
        const body=await res.json();
        if (resetEpochRef.current !== requestEpoch) return;
        if(!res.ok)throw Error(body.error||'无法取得真实日 K，请重试');
        const result=body.result as BacktestResult;
        if(result?.strategyId!==id||result.strategyVersion!==version||result.marketData?.provider!=='tencent'||result.rangeKey!==rangeKey)throw Error('回测返回的数据与本次请求不符');
        if(stateRef.current.strategies.find(s=>s.id===id)?.version!==version)return;
        setBacktestResults(prev=>({...prev,[strategyId]:result}));
        setBacktestRunStatus(prev=>({...prev,[strategyId]:{loading:false}}));
      }catch(error){
        if (resetEpochRef.current !== requestEpoch) return;
        const message=error instanceof Error&&error.name==='TimeoutError'?'真实行情请求超时，可重试':error instanceof Error?error.message:'回测未完成，可重试';
        setBacktestRunStatus(prev=>({...prev,[strategyId]:{loading:false,error:message}}));
      }finally{
        if (resetEpochRef.current === requestEpoch) {
          activeBacktests.current.delete(strategyId);
          setBacktestRunStatus(prev=>prev[strategyId]?.loading?({...prev,[strategyId]:{loading:false}}):prev);
        }
      }
    },
    [],
  );

  const updateStrategyRules = useCallback(
    (strategyId: string, patch: Partial<StrategyRules>, summary: string, resetLedger = false) => {
      const currentStrat = stateRef.current.strategies.find((s) => s.id === strategyId);
      if (!currentStrat) return;
      if (currentStrat.status === 'archived') {
        showToast('该策略已归档封存（只读状态），不可直接修改规则');
        return;
      }

      const nextRules = clampStrategyRules({ ...currentStrat.rules, ...patch });
      const nextVersion = currentStrat.version + 1;
      const nowStr = new Date().toLocaleString('zh-CN', { hour12: false });

      // 若另开空仓新账本，先完整封存旧版账本战绩快照写入版本历史，严禁抹掉！
      const currentLedger = stateRef.current.ledgers[strategyId];
      const archivedSnapshot =
        resetLedger && currentLedger ? createArchivedLedgerSnapshot(currentLedger, ledgerQuotes) : undefined;
      if (archivedSnapshot && !Number.isFinite(archivedSnapshot.finalValue)) {
        showToast('部分持仓待真实行情，暂无法封存期末资产并重置账本');
        return;
      }

      // 保存上一版回测结果供升版后并排 Diff 对比，并清空当前缓存强迫重新回测
      const prevBt = stateRef.current.backtestResults[strategyId];
      if (prevBt) {
        setPreviousBacktestResults((prev) => ({ ...prev, [strategyId]: prevBt }));
      }
      setBacktestResults((prev) => {
        const next = { ...prev };
        delete next[strategyId];
        return next;
      });

      setStrategies((prev) =>
        prev.map((s) => {
          if (s.id !== strategyId) return s;
          // 如果封存了旧版账本，把快照附挂到旧版本记录上
          const updatedHistory = s.versionHistory.map((h, idx) =>
            idx === 0 && archivedSnapshot ? { ...h, archivedLedger: archivedSnapshot } : h,
          );
          return {
            ...s,
            version: nextVersion,
            rules: nextRules,
            updatedAt: nowStr,
            versionHistory: [
              {
                version: nextVersion,
                updatedAt: nowStr,
                summary,
                rules: nextRules,
              },
              ...updatedHistory,
            ],
          };
        }),
      );

      if (resetLedger) {
        setLedgers((prev) => ({
          ...prev,
          [strategyId]: {
            strategyId,
            initialCapital: nextRules.initialCapital,
            cash: nextRules.initialCapital,
            positions: [],
            orders: [],
            equityHistory: [],
          },
        }));
      }

      showToast(
        resetLedger
          ? `策略已升版至 v${nextVersion}，旧版战绩已永久封存并开启空仓新账本`
          : `策略规则已升级至 v${nextVersion}（老版本留痕，旧回测已自动刷新）`,
      );
    },
    [showToast, ledgerQuotes],
  );

  const setStrategyStatus = useCallback(
    (strategyId: string, status: StrategyStatus) => {
      const target = stateRef.current.strategies.find((s) => s.id === strategyId);
      if (!target) return;
      if (target.status === 'archived' && status !== 'archived') {
        showToast('已归档策略处于永久只读封存态，不能直接重新上架');
        return;
      }

      setStrategies((prev) =>
        prev.map((s) =>
          s.id === strategyId
            ? { ...s, status, updatedAt: new Date().toLocaleString('zh-CN', { hour12: false }) }
            : s,
        ),
      );

      if (status === 'running') {
        setLedgers((prev) => {
          if (prev[strategyId]) return prev;
          const cap = target.rules.initialCapital || 100000;
          return {
            ...prev,
            [strategyId]: {
              strategyId,
              initialCapital: cap,
              cash: cap,
              positions: [],
              orders: [],
              equityHistory: [],
            },
          };
        });
      }

      const labelMap: Record<StrategyStatus, string> = {
        draft: '草稿',
        running: '上架运行中',
        paused: '已暂停（保留持仓与止损风控，仅停新买）',
        archived: '已归档封存（只读）',
      };
      showToast(`策略「${target.name}」状态已切换为：${labelMap[status]}`);
    },
    [showToast],
  );

  const reorderStrategyWidgets = useCallback((strategyId: string, widgets: DashboardWidgetId[]) => {
    setStrategies((prev) => prev.map((s) => (s.id === strategyId ? { ...s, dashboardWidgets: widgets } : s)));
  }, []);

  const markKey = useMemo(() => JSON.stringify(Object.values(ledgers).map(l => [l.strategyId, l.initialCapital,
    l.positions.map(p => p.id), l.orders.filter(o => o.status === 'filled').map(o => o.id)])), [ledgers]);
  useEffect(() => {
    let active = true;
    let busy = false;
    async function refresh() {
      if (!active || busy || scanLock.current) return;
      const snapshot = stateRef.current.ledgers;
      if (!Object.values(snapshot).some(l => l.positions.length || l.orders.some(o => o.status === 'filled'))) {
        setLedgerQuotes({});
        return;
      }
      busy = true;
      const generation = marketGeneration.current;
      try {
        const result = isHarnessEmbedded
          ? await simulationPost<Awaited<ReturnType<typeof markRealLedgers>>>('mark', { ledgers: snapshot })
          : await markRealLedgers(snapshot, clientFrame);
        if (!active || generation !== marketGeneration.current) return;
        setLedgerQuotes(result.quotes);
        setLedgers(prev => {
          const next = { ...prev };
          let changed = false;
          for (const [id, history] of Object.entries(result.equityHistories)) {
            if (prev[id] === snapshot[id] && JSON.stringify(prev[id].equityHistory) !== JSON.stringify(history)) {
              next[id] = { ...prev[id], equityHistory: history };
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      } catch {
        if (active && generation === marketGeneration.current) setLedgerQuotes({});
      } finally { busy = false; }
    }
    void refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [markKey, isHarnessEmbedded]);

  const scanLedgers = useCallback(async (id?: string, opts?: { silent?: boolean; dueOnly?: boolean }) => {
    if (scanLock.current) return;
    const start = { ...stateRef.current };
    const now = new Date();
    const selected = start.strategies.filter((s) => {
      if (id && s.id !== id) return false;
      if (!start.ledgers[s.id] || manualOrders.current.has(s.id)) return false;
      if (opts?.dueOnly) return shouldAutoScanStrategy(s, now, start.ledgers[s.id].positions.length > 0);
      return s.status === 'running' || s.status === 'paused';
    });
    if (!selected.length) {
      if (!opts?.silent) showToast('当前没有运行中或带持仓监控的策略');
      return;
    }
    const epoch = resetEpochRef.current;
    scanLock.current = true;
    marketGeneration.current++;
    setIsScanningLedgers(true);
    try {
      const request = { strategies: selected, ledgers: start.ledgers, existingSignals: start.signals,
        watchlists: start.watchlists, enableFees: start.settings.enableFees };
      const result = isHarnessEmbedded
        ? await simulationPost<Awaited<ReturnType<typeof scanRealLedgers>>>('scan', request)
        : await scanRealLedgers(request, clientFrame);
      if (epoch !== resetEpochRef.current) return;
      if (!result.ok) {
        const missing = new Set(result.unavailableCodes ?? []);
        setLedgerQuotes(prev => Object.fromEntries(Object.entries(prev).filter(([code, quote]) => !missing.has(code) || quote !== start.ledgerQuotes[code])));
        if (!opts?.silent) showToast(result.summary || result.error);
        return;
      }
      const current = stateRef.current;
      const unchanged = selected.filter(
        (s) => !manualOrders.current.has(s.id) && current.strategies.includes(s) && current.settings.enableFees === start.settings.enableFees &&
          (s.rules.poolPreset !== 'watchlist' || current.watchlists === start.watchlists) && current.ledgers[s.id] === start.ledgers[s.id],
      );
      if (!unchanged.length) {
        if (!opts?.silent) showToast('扫盘期间策略或账本已修改，请重新扫盘');
        return;
      }
      const accepted = Object.fromEntries(unchanged.map(s => [s.id, result.ledgers[s.id]]));
      stateRef.current.ledgers = { ...current.ledgers, ...accepted };
      setLedgers(prev => ({ ...prev, ...accepted }));
      if (result.reports) {
        setScanReports(prev => ({
          ...prev,
          ...Object.fromEntries(unchanged.filter(s => result.reports[s.id]).map(s => [s.id, result.reports[s.id]])),
        }));
      }
      const ids = new Set(unchanged.map(s => s.id));
      setStrategies(prev => prev.map(s => ids.has(s.id) ? { ...s, lastScanAt: result.scannedAt } : s));
      setLedgerQuotes(prev => {
        const next = { ...prev };
        for (const [code, quote] of Object.entries(result.quotes)) {
          if (!prev[code] || quote.date > prev[code].date || (quote.date === prev[code].date && prev[code] === start.ledgerQuotes[code])) {
            next[code] = quote;
          }
        }
        return next;
      });
      const acceptedSignals = result.newSignals.filter(sig => ids.has(sig.strategyId));
      if (acceptedSignals.length) setSignals(prev => [...acceptedSignals, ...prev]);
      const urgent = acceptedSignals.filter(s => s.isUrgent);
      if (urgent.length) {
        const summary = current.settings.quietHoursEnabled ? urgent.map(s => s.title).join('、') : result.summary;
        showToast('紧急风控提醒：' + summary);
      } else if (!opts?.silent && !current.settings.quietHoursEnabled && (current.settings.notifyInApp || !acceptedSignals.length)) {
        showToast(result.summary);
      } else if (opts?.silent && acceptedSignals.length && !current.settings.quietHoursEnabled && current.settings.notifyInApp) {
        showToast(`自动扫盘成交：${acceptedSignals.map(s => s.title).join('、')}`);
      }
    } catch (error) {
      if (!opts?.silent && epoch === resetEpochRef.current) {
        showToast(error instanceof Error ? error.message : '真实扫盘失败，本次未记账');
      }
    } finally {
      if (epoch === resetEpochRef.current) {
        scanLock.current = false;
        setIsScanningLedgers(false);
      }
    }
  }, [isHarnessEmbedded, showToast]);
  const triggerStrategyScan = useCallback((id: string) => scanLedgers(id), [scanLedgers]);
  const triggerScanAllRunning = useCallback(() => scanLedgers(), [scanLedgers]);

  // 自动值守扫盘调度：按策略频率（首次未扫立即首扫 + 盘中 15 分钟 / 收盘 15:05 自动扫盘，同交易日幂等不重复下单）
  useEffect(() => {
    if (typeof window === 'undefined' || typeof fetch !== 'function') return;
    let disposed = false;
    const checkDue = () => {
      if (disposed || document.visibilityState === 'hidden' || scanLock.current) return;
      void scanLedgers(undefined, { silent: true, dueOnly: true });
    };
    document.addEventListener('visibilitychange', checkDue);
    const bootTimer = window.setTimeout(checkDue, 2500);
    const interval = window.setInterval(checkDue, 60_000);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', checkDue);
      window.clearTimeout(bootTimer);
      window.clearInterval(interval);
    };
  }, [scanLedgers]);

  useEffect(() => {
    if (activeModule !== 'simulation') return;
    if (typeof window === 'undefined' || typeof fetch !== 'function') return;
    if (document.visibilityState !== 'hidden') void scanLedgers(undefined, { silent: true, dueOnly: true });
  }, [activeModule, scanLedgers]);

  // 手动按真实腾讯行情价模拟建仓与平仓
  const manualOrder = useCallback(async (side: 'buy' | 'sell', id: string, query: string, shares?: number) => {
    if (manualOrders.current.has(id)) return false;
    const start = { ...stateRef.current };
    const strategy = start.strategies.find(s => s.id === id);
    const ledger = start.ledgers[id];
    if (!ledger || !strategy || strategy.status === 'archived') {
      showToast('该账本不可下单');
      return false;
    }
    if (!query.trim()) { showToast('请输入股票代码或简称'); return false; }
    if (shares !== undefined && (!Number.isSafeInteger(shares) || shares <= 0 || shares % 100 !== 0)) {
      showToast('股数须为 100 的正整数倍');
      return false;
    }
    const epoch = resetEpochRef.current;
    manualOrders.current.add(id);
    try {
      const frame = await clientFrame(query.trim(), 'none', 'day');
      if (epoch !== resetEpochRef.current) return false;
      const quote = manualQuote(frame, query.trim(), side);
      const current = stateRef.current;
      const latest = current.ledgers[id];
      if (!current.strategies.includes(strategy) || !latest || latest.orders !== ledger.orders ||
          latest.positions !== ledger.positions || latest.cash !== ledger.cash) {
        showToast('取价期间账本已更新，请核对后重新下单');
        return false;
      }
      const params = { strategy, ledger: latest, quote, enableFees: current.settings.enableFees, existingQuotes: current.ledgerQuotes };
      const result = side === 'buy' ? executeManualSimBuy({ ...params, requestedShares: shares })
        : executeManualSimSell({ ...params, stockCode: query });
      if (!result.ok) { showToast(result.error); return false; }
      marketGeneration.current++;
      stateRef.current.ledgers = { ...current.ledgers, [id]: result.nextLedger };
      stateRef.current.ledgerQuotes = { ...current.ledgerQuotes, [quote.code]: quote };
      setLedgers(prev => ({ ...prev, [id]: result.nextLedger }));
      setLedgerQuotes(prev => ({ ...prev, [quote.code]: quote }));
      setSignals(prev => [result.signal, ...prev]);
      showToast(`${strategy.name} · 已按 ${quote.date} 行情 ¥${quote.price.toFixed(2)} 模拟${side === 'buy' ? '买入' : '卖出'} ${quote.name} ${result.order.shares} 股`);
      return true;
    } catch (error) {
      if (epoch === resetEpochRef.current) showToast(error instanceof Error ? error.message : '行情不可用，本次未成交');
      return false;
    } finally {
      if (epoch === resetEpochRef.current) manualOrders.current.delete(id);
    }
  }, [showToast]);
  const manualSimBuy = useCallback((id: string, query: string, shares?: number) =>
    manualOrder('buy', id, query, shares), [manualOrder]);
  const manualSimSell = useCallback((id: string, code: string) => manualOrder('sell', id, code), [manualOrder]);

  // 信号中心与实盘跟单双向同步（彻底消除状态割裂！）
  const unreadSignalsCount = useMemo(() => signals.filter((s) => !s.read).length, [signals]);

  const markSignalRead = useCallback((signalId: string) => {
    setSignals((prev) => prev.map((s) => (s.id === signalId ? { ...s, read: true } : s)));
  }, []);

  const markAllSignalsRead = useCallback(() => {
    setSignals((prev) => prev.map((s) => ({ ...s, read: true })));
  }, []);

  const toggleRealFollowOnSignal = useCallback(
    (signalId: string) => {
      const targetSig = stateRef.current.signals.find((s) => s.id === signalId);
      if (!targetSig) return;
      const nextFollow = !targetSig.realFollowed;

      // 1. 同步更新同策略同标的的信号
      setSignals((prev) =>
        prev.map((s) => {
          if (s.id !== signalId && !(s.strategyId === targetSig.strategyId && s.stockCode === targetSig.stockCode)) {
            return s;
          }
          const isSellLike = s.kind === 'sell' || s.kind === 'stop_loss' || s.kind === 'countdown_due';
          return {
            ...s,
            realFollowed: nextFollow,
            isUrgent: nextFollow && isSellLike ? true : s.kind === 'stop_loss',
          };
        }),
      );

      // 2. 双向联动更新对应策略模拟账本持仓的实盘跟单标记
      setLedgers((prev) => {
        const ledger = prev[targetSig.strategyId];
        if (!ledger) return prev;
        return {
          ...prev,
          [targetSig.strategyId]: {
            ...ledger,
            positions: ledger.positions.map((p) =>
              p.stockCode === targetSig.stockCode
                ? { ...p, realFollowed: nextFollow, realCostPrice: nextFollow ? p.realCostPrice ?? p.buyPrice : p.realCostPrice }
                : p,
            ),
          },
        };
      });

      showToast(
        nextFollow
          ? `已标记「${targetSig.stockName}」实盘跟单（已同步至持仓账本，后续止损/到期自动升为强提醒）`
          : `已取消「${targetSig.stockName}」实盘跟单标记`,
      );
    },
    [showToast],
  );

  const toggleRealFollowOnPosition = useCallback(
    (strategyId: string, stockCode: string) => {
      const ledger = stateRef.current.ledgers[strategyId];
      const targetPos = ledger?.positions.find((p) => p.stockCode === stockCode);
      if (!targetPos) return;
      const nextFollow = !targetPos.realFollowed;

      setLedgers((prev) => {
        const cur = prev[strategyId];
        if (!cur) return prev;
        return {
          ...prev,
          [strategyId]: {
            ...cur,
            positions: cur.positions.map((p) =>
              p.stockCode === stockCode
                ? { ...p, realFollowed: nextFollow, realCostPrice: nextFollow ? p.realCostPrice ?? p.buyPrice : p.realCostPrice }
                : p,
            ),
          },
        };
      });

      // 双向同步信号中心同策略同标的跟单状态
      setSignals((prev) =>
        prev.map((s) => {
          if (s.strategyId !== strategyId || s.stockCode !== stockCode) return s;
          const isSellLike = s.kind === 'sell' || s.kind === 'stop_loss' || s.kind === 'countdown_due';
          return {
            ...s,
            realFollowed: nextFollow,
            isUrgent: nextFollow && isSellLike ? true : s.kind === 'stop_loss',
          };
        }),
      );

      showToast(
        nextFollow
          ? `已标记「${targetPos.stockName}」实盘跟单，可在持仓卡片微调实盘成本价`
          : `已取消「${targetPos.stockName}」实盘跟单标记`,
      );
    },
    [showToast],
  );

  const updatePositionRealCost = useCallback(
    (strategyId: string, stockCode: string, realCostPrice: number | undefined) => {
      setLedgers((prev) => {
        const cur = prev[strategyId];
        if (!cur) return prev;
        return {
          ...prev,
          [strategyId]: {
            ...cur,
            positions: cur.positions.map((p) =>
              p.stockCode === stockCode
                ? { ...p, realCostPrice: realCostPrice !== undefined && realCostPrice > 0 ? Number(realCostPrice.toFixed(2)) : undefined }
                : p,
            ),
          },
        };
      });
      showToast('已更新实盘跟单成本价');
    },
    [showToast],
  );

  const updateOrderNote = useCallback(
    (strategyId: string, orderId: string, note: string) => {
      setLedgers((prev) => {
        const ledger = prev[strategyId];
        if (!ledger) return prev;
        return {
          ...prev,
          [strategyId]: {
            ...ledger,
            orders: ledger.orders.map((o) => (o.id === orderId ? { ...o, note } : o)),
          },
        };
      });
      showToast('交易复盘笔记已保存');
    },
    [showToast],
  );

  const updateSignalNote = useCallback(
    (signalId: string, note: string) => {
      setSignals((prev) => prev.map((s) => (s.id === signalId ? { ...s, note } : s)));
      showToast('信号随手记已保存');
    },
    [showToast],
  );

  // 点击信号直达触发依据（公告类定位高亮原句；形态类自动画箱体并定位触发日！）
  const navigateToSignalEvidence = useCallback(
    (sig: SignalItem) => {
      markSignalRead(sig.id);
      if (sig.filingId) {
        locateFilingParagraph(sig.stockCode, sig.filingId, sig.filingParagraphId ?? 'original');
        return;
      }
      const strat = stateRef.current.strategies.find(s => s.id === sig.strategyId);
      if (strat?.kind === 'box_breakout') {
        void clientFrame(sig.stockCode).then(frame => {
          if (frame.source !== 'tencent' || frame.stock.isSuspendedToday) return;
          const stock = { ...frame.stock, bars: frame.stock.bars.filter(b => b.date <= sig.triggerDate) };
          const anns = buildAiBoxAnnotations(stock, strat.rules.boxLookbackDays ?? 50);
          if (anns.length) addAnnotationsForStock(stock.code, anns);
        }).catch(() => {});
      }
      locateKlineDate(sig.stockCode, sig.triggerDate);
    },
    [addAnnotationsForStock, locateFilingParagraph, locateKlineDate, markSignalRead],
  );

  // 个人复盘笔记（增 / 改 / 删）
  const addUserNote = useCallback(
    (stockCode: string, content: string) => {
      const clean = content.trim();
      if (!clean) return;
      setNotes((prev) => [
        {
          id: `note-${Date.now()}`,
          stockCode,
          content: clean,
          createdAt: new Date().toLocaleString('zh-CN', { hour12: false }),
        },
        ...prev,
      ]);
      showToast('个股复盘笔记已保存');
    },
    [showToast],
  );

  const editUserNote = useCallback(
    (noteId: string, content: string) => {
      const clean = content.trim();
      if (!clean) return;
      setNotes((prev) => prev.map((n) => (n.id === noteId ? { ...n, content: clean } : n)));
      showToast('复盘笔记已更新');
    },
    [showToast],
  );

  const deleteUserNote = useCallback(
    (noteId: string) => {
      setNotes((prev) => prev.filter((n) => n.id !== noteId));
      showToast('已删除复盘笔记');
    },
    [showToast],
  );

  // 实时读屏上下文快照（按当前页面定制：首页自选组/大盘、行情个股/框选/公告、策略/子页、模拟盘持仓/信号）
  const contextSnapshot: WorkspaceContextSnapshot = useMemo(() => {
    const stock = STOCK_MAP[selectedStockCode];
    const strat = strategies.find((s) => s.id === activeStrategyId);
    const activeFiling = stockDetailTab === 'filings' && /^\d+$/.test(highlightedFiling?.filingId ?? '') ? highlightedFiling : undefined;
    const activeWl = watchlists.find((w) => w.id === activeWatchlistId) ?? watchlists[0];
    const activeWatchlistStocks = (activeWl?.stockCodes ?? []).slice(0, 12).map((code) => {
      const item = STOCK_MAP[code];
      return item ? `${item.name}(${code})` : code;
    });
    const positionNames: string[] = [];
    let totalPositions = 0;
    for (const ledger of Object.values(ledgers)) {
      for (const pos of ledger.positions) {
        totalPositions += 1;
        const label = `${pos.stockName}(${pos.stockCode})`;
        if (positionNames.length < 10 && !positionNames.includes(label)) {
          positionNames.push(label);
        }
      }
    }

    return {
      activeModule,
      stockCode: selectedStockCode,
      stockName: stock?.name ?? selectedStockCode,
      period,
      adjustMode,
      selectedRange,
      activeTab: stockDetailTab,
      activeFilingId: activeFiling?.filingId,
      activeStrategyId: strat?.id,
      activeStrategyName: strat?.name,
      strategySubTab,
      activeWatchlistName: activeWl?.name,
      activeWatchlistStocks,
      simulationSummary: {
        totalPositions,
        positionNames,
        unreadSignals: unreadSignalsCount,
      },
      removedContextKeys,
    };
  }, [
    activeModule,
    selectedStockCode,
    period,
    adjustMode,
    selectedRange,
    stockDetailTab,
    highlightedFiling,
    strategies,
    activeStrategyId,
    strategySubTab,
    watchlists,
    activeWatchlistId,
    ledgers,
    unreadSignalsCount,
    removedContextKeys,
  ]);

  const removeContextKey = useCallback((key: string) => {
    setRemovedContextKeys((prev) => (prev.includes(key) ? prev : [...prev, key]));
  }, []);

  const restoreAllContextKeys = useCallback(() => {
    setRemovedContextKeys([]);
  }, []);

  // 执行 AI 直接“看图/定位/编排”动作
  const applyDirectActions = useCallback(
    (actions: DirectHarnessAction[]) => {
      for (const act of actions) {
        if (act.type === 'switch_module') {
          setActiveModule(act.module);
        } else if (act.type === 'open_stock') {
          if (act.overlays) setMainOverlays(act.overlays);
          if(STOCK_MAP[act.stockCode])selectStock(act.stockCode,{switchToMarket:true,period:act.period??'day'});
          else void clientFrame(act.stockCode).then(()=>selectStock(act.stockCode,{switchToMarket:true,period:act.period??'day'})).catch(()=>showToast('暂未取得该股行情'));
        } else if (act.type === 'draw_box') {
          void clientFrame(act.stockCode).then(({stock:st})=>{
            if(st.isSuspendedToday)return;
            const anns=buildAiBoxAnnotations(st,act.lookbackDays??50,act.customRange);
            if(anns.length)addAnnotationsForStock(act.stockCode,anns);
          }).catch(()=>showToast('暂未取得该股行情'));
        } else if (act.type === 'locate_filing') {
          locateFilingParagraph(act.stockCode, act.filingId, act.paragraphId);
        } else if (act.type === 'open_strategy') {
          setActiveStrategyId(act.strategyId);
          setStrategySubTab(act.subTab ?? 'dashboard');
          setActiveModule('strategy');
        } else if (act.type === 'arrange_dashboard') {
          reorderStrategyWidgets(act.strategyId, act.widgets);
          showToast(`已为你编排「${act.label}」专属动态看板`);
        }
      }
    },
    [addAnnotationsForStock, locateFilingParagraph, reorderStrategyWidgets, selectStock, showToast],
  );

  // 桥接通道 A：防抖上报实时读屏上下文与策略摘要给 DeepSeek Harness Host（绝不重复轮询命令队列）
  useEffect(() => {
    if (!enableHostBridge) return;
    const timer = window.setTimeout(() => {
      const st = stateRef.current;
      const payload = {
        context: contextSnapshot,
        briefingInput,
        watchlistCodes: briefingInput.watchlistCodes,
        positions: briefingInput.positions,
        strategies: st.strategies.map((s) => ({
          rawIdea: '', createdAt: s.createdAt, updatedAt: s.updatedAt, versionHistory: [],
          id: s.id,
          name: s.name,
          kind: s.kind,
          status: s.status,
          version: s.version,
          rules: s.rules,
          dashboardWidgets: s.dashboardWidgets,
        })),
        enableFees: st.settings.enableFees,
        ledgersSummary: Object.fromEntries(
          Object.entries(st.ledgers).map(([id, l]) => [
            id,
            {
              cash: l.cash,
              positions: l.positions.map((p) => ({
                stockCode: p.stockCode,
                stockName: p.stockName,
                shares: p.shares,
                buyPrice: p.buyPrice,
                stopLossPrice: p.stopLossPrice,
                realFollowed: p.realFollowed,
                targetSellDaysLeft: p.targetSellDaysLeft,
              })),
            },
          ]),
        ),
        unreadSignalsCount,
      };
      fetch('/whaledesk-api/context', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).catch(() => {
        // 离线或独立开发预览下静默跳过
      });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [enableHostBridge, contextSnapshot, strategies, ledgers, unreadSignalsCount, settings.enableFees, briefingInput]);

  // 统一执行结构化提案落盘（前置校验归档只读态，供侧栏、原生顶部确认横条与对话流内联卡片共同复用）
  const executeProposalPayload = useCallback(
    (prop: PendingProposal): boolean => {
      if (prop.kind === 'update_strategy_rules' || prop.kind === 'toggle_strategy_status') {
        const strategyId = String(prop.payload.strategyId ?? '');
        const targetStrat = stateRef.current.strategies.find((s) => s.id === strategyId);
        if (!targetStrat) {
          showToast('目标策略不存在，已自动取消本次提案');
          return false;
        }
        if (targetStrat.status === 'archived') {
          showToast(`策略「${targetStrat.name}」已归档封存（只读状态），操作已拦截`);
          return false;
        }
      }

      if (prop.kind === 'create_watchlist_group') {
        const name = String(prop.payload.name ?? 'AI 自选分组');
        const stockCodes = (prop.payload.stockCodes as string[]) ?? [];
        const newId = `grp-ai-${Date.now()}`;
        setWatchlists((prev) => [
          ...prev,
          { id: newId, name, kind: 'strategy', stockCodes, pinnedCodes: stockCodes.slice(0, 1) },
        ]);
        setActiveWatchlistId(newId);
        setActiveModule('market');
        showToast(`已创建自选分组「${name}」（${stockCodes.length} 只）`);
      } else if (prop.kind === 'create_strategy') {
        const name = String(prop.payload.name ?? '新建白话策略');
        const rawIdea = String(prop.payload.rawIdea ?? '');
        const kind = (prop.payload.kind as Strategy['kind']) ?? 'box_breakout';
        const rules = clampStrategyRules(prop.payload.rules as StrategyRules);
        const newId = `strat-${Date.now()}`;
        const nowStr = new Date().toLocaleString('zh-CN', { hour12: false });
        const widgets: DashboardWidgetId[] =
          kind === 'box_breakout'
            ? ['box_mini_wall', 'breakout_radar', 'box_positions']
            : ['earnings_calendar', 'surprise_rank', 'holding_countdown'];

        const newStrategy: Strategy = {
          id: newId,
          name,
          rawIdea,
          kind,
          status: 'draft',
          version: 1,
          rules,
          versionHistory: [{ version: 1, updatedAt: nowStr, summary: '白话起草初版 v1', rules }],
          dashboardWidgets: widgets,
          createdAt: nowStr,
          updatedAt: nowStr,
        };

        setStrategies((prev) => [newStrategy, ...prev]);
        setLedgers((prev) => ({
          ...prev,
          [newId]: {
            strategyId: newId,
            initialCapital: rules.initialCapital,
            cash: rules.initialCapital,
            positions: [],
            orders: [],
            equityHistory: [],
          },
        }));

        setActiveStrategyId(newId);
        setStrategySubTab('card');
        setActiveModule('strategy');
        showToast(`白话策略「${name}」已创建，独立模拟账本 ¥${rules.initialCapital.toLocaleString()} 已分配`);
      } else if (prop.kind === 'update_strategy_rules') {
        const strategyId = String(prop.payload.strategyId ?? '');
        const patchRules = (prop.payload.patchRules as Partial<StrategyRules>) ?? {};
        const summary = String(prop.payload.summary ?? 'AI 协作优化升版');
        updateStrategyRules(strategyId, patchRules, summary, false);
        setActiveStrategyId(strategyId);
        setActiveModule('strategy');
      } else if (prop.kind === 'toggle_strategy_status') {
        const strategyId = String(prop.payload.strategyId ?? '');
        const nextStatus = (prop.payload.nextStatus as StrategyStatus) ?? 'paused';
        setStrategyStatus(strategyId, nextStatus);
      }
      return true;
    },
    [setStrategyStatus, showToast, updateStrategyRules],
  );

  const confirmHostProposal = useCallback(
    (proposalId: string) => {
      const target = pendingHostProposals.find((p) => p.id === proposalId);
      setPendingHostProposals((prev) => prev.filter((p) => p.id !== proposalId));
      if (!target) return;
      executeProposalPayload(target);
    },
    [executeProposalPayload, pendingHostProposals],
  );

  const dismissHostProposal = useCallback(
    (proposalId: string) => {
      setPendingHostProposals((prev) => prev.filter((p) => p.id !== proposalId));
      showToast('已取消本次写入提案');
    },
    [showToast],
  );

  // 桥接通道 B：订阅来自 client.tsx 单一轮询总线的 Host 命令（彻底杜绝双轮询竞态！）
  const seenBridgeCmdIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!enableHostBridge || !subscribeHostCommands) return;
    return subscribeHostCommands((cmd) => {
      if (seenBridgeCmdIdsRef.current.has(cmd.id)) return;
      seenBridgeCmdIdsRef.current.add(cmd.id);
      if (seenBridgeCmdIdsRef.current.size > 200) {
        const firstKey = seenBridgeCmdIdsRef.current.values().next().value;
        if (firstKey) seenBridgeCmdIdsRef.current.delete(firstKey);
      }
      if (cmd.kind === 'briefing_updated') {
        setBriefingRevision(n => n + 1);
        if (!cmd.silent) showToast('DeepSeek 已更新「今日最关心的 3 件事」');
      } else if (cmd.kind === 'direct_action' && cmd.directAction) {
        applyDirectActions([cmd.directAction]);
        if (cmd.summary) showToast(`DeepSeek 已联动盘面：${cmd.summary}`);
      } else if (cmd.kind === 'apply_confirmed_proposal' && cmd.proposal) {
        // 用户已在 DeepSeek 对话流内联卡片里点过「确认写入」，直接落盘并清除同 id 待确认条
        setPendingHostProposals((prev) => prev.filter((p) => p.id !== cmd.proposal!.id));
        executeProposalPayload(cmd.proposal);
      } else if (cmd.kind === 'proposal' && cmd.proposal) {
        // 原生嵌入态不再强行弹出冗余内置侧栏，而是展示在鲸盘顶部非遮挡确认横条
        setPendingHostProposals((prev) =>
          prev.some((p) => p.id === cmd.proposal!.id) ? prev : [cmd.proposal!, ...prev].slice(0, 5),
        );
        showToast('收到 DeepSeek 写入确认提案，可在顶部确认条或对话卡片中核对生效');
      }
    });
  }, [enableHostBridge, subscribeHostCommands, applyDirectActions, executeProposalPayload, showToast]);

  // 桥接通道 C：同步未读信号角标给 DeepSeek Harness 左侧栏入口按钮（受 notifyHarness 开关控制）
  const hostUnreadCount = settings.quietHoursEnabled ? signals.filter(s => !s.read && s.isUrgent).length : unreadSignalsCount;
  useEffect(() => {
    onUnreadBadgeChange?.(settings.notifyHarness ? hostUnreadCount : 0);
  }, [onUnreadBadgeChange, settings.notifyHarness, hostUnreadCount]);

  const focusChatWithTemplate = useCallback(
    (template: string) => {
      if (isHarnessEmbedded) {
        if (onFillHostInput?.(template)) {
          showToast('已填入底部 DeepSeek 输入框，可直接编辑发送');
          return;
        }
        showToast('请先在 DeepSeek 新建或打开一个会话，再使用底部输入框提问');
        return;
      }
      setSidebarOpen(true);
      setChatDraftText(template);
    },
    [isHarnessEmbedded, onFillHostInput, showToast],
  );

  const clearChatMessages = useCallback(() => {
    setDraftSession(null);
    setChatMessages(buildInitialChatMessages());
    showToast('已开启新对话');
  }, [showToast]);

  const sendChatMessage = useCallback(
    async (text: string) => {
      const clean = text.trim();
      if (!clean) return;

      if (isHarnessEmbedded) {
        if (onSendToHostChat && await onSendToHostChat(clean)) {
          showToast('已发往 DeepSeek 主对话分析（可切到「对话」标签页查看实时回复）');
          return;
        }
        if (onFillHostInput && onFillHostInput(clean)) {
          showToast('已将问题填入底部 DeepSeek 输入框，请发送');
          return;
        }
        showToast('请先在 DeepSeek 新建或打开一个会话后再提问');
        return;
      }

      if (inFlightRef.current) return;
      inFlightRef.current = true;
      setSidebarOpen(true);
      setIsAgentThinking(true);

      const nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      const userMsg: ChatMessage = {
        id: `msg-u-${Date.now()}`,
        role: 'user',
        content: clean,
        createdAt: nowStr,
      };
      setChatMessages((prev) => [...prev, userMsg]);

      try {
        const snap = stateRef.current;
        const result = await runDeepSeekTurn({
          userInput: clean,
          context: contextSnapshot,
          strategies: snap.strategies,
          ledgers: snap.ledgers,
          draftSession: snap.draftSession,
          settings: snap.settings,
          historyMessages: snap.chatMessages,
        });

        if (result.executedTools.includes('汇总全策略独立模拟账本')) {
          const current = stateRef.current;
          result.replyText = current.strategies.map(strategy => {
            const ledger = current.ledgers[strategy.id];
            if (!ledger) return strategy.name + '：暂无模拟账本';
            const stats = evaluateLedger(ledger, current.ledgerQuotes, { strictReal: true });
            const value = stats.hasIncompleteQuotes ? '总资产 --，部分持仓待真实行情'
              : `总资产 ¥${stats.totalValue.toLocaleString()}，累计盈亏 ¥${stats.totalPnl.toLocaleString()}（${stats.returnPct}%）`;
            return `- **${strategy.name}**：${value}，可用现金 ¥${ledger.cash.toLocaleString()}，持仓 ${ledger.positions.length} 只`;
          }).join('\n');
        }

        if (result.apiWarning) {
          showToast(result.apiWarning);
        }

        if (result.nextDraftSession !== undefined) {
          setDraftSession(result.nextDraftSession);
        }
        if (result.directActions.length > 0) {
          applyDirectActions(result.directActions);
        }

        const aiMsg: ChatMessage = {
          id: `msg-a-${Date.now() + 1}`,
          role: 'assistant',
          content: result.replyText,
          createdAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
          executedTools: result.executedTools.length > 0 ? result.executedTools : undefined,
          anchors: result.anchors.length > 0 ? result.anchors : undefined,
          quickOptions: result.quickOptions,
          proposal: result.proposal,
        };
        setChatMessages((prev) => [...prev, aiMsg]);
      } catch {
        showToast('AI 协作响应异常，请重试');
      } finally {
        inFlightRef.current = false;
        setIsAgentThinking(false);
      }
    },
    [applyDirectActions, contextSnapshot, isHarnessEmbedded, onFillHostInput, onSendToHostChat, showToast],
  );

  // 确认提案：真正执行改数据动作（复用 executeProposalPayload，前置拦截归档策略绝不伪造成功！）
  const confirmProposal = useCallback(
    (messageId: string) => {
      const targetMsg = stateRef.current.chatMessages.find((m) => m.id === messageId);
      const prop = targetMsg?.proposal;
      if (!prop || prop.status !== 'pending') return;

      const ok = executeProposalPayload(prop);
      setChatMessages((prev) =>
        prev.map((m) =>
          m.id === messageId && m.proposal
            ? { ...m, proposal: { ...m.proposal, status: ok ? 'confirmed' : 'cancelled' } }
            : m,
        ),
      );
    },
    [executeProposalPayload],
  );

  const cancelProposal = useCallback(
    (messageId: string) => {
      setChatMessages((prev) =>
        prev.map((m) =>
          m.id === messageId && m.proposal ? { ...m, proposal: { ...m.proposal, status: 'cancelled' } } : m,
        ),
      );
      showToast('已取消本次写入操作');
    },
    [showToast],
  );

  const executeChatAnchor = useCallback(
    (anchor: ChatAnchor) => {
      const a = anchor.action;
      if (a.type === 'open_stock') {
        selectStock(a.stockCode, { switchToMarket: true });
      } else if (a.type === 'open_stock_filings') {
        selectStock(a.stockCode, { switchToMarket: true, detailTab: 'filings' });
      } else if (a.type === 'draw_box') {
        selectStock(a.stockCode, { switchToMarket: true, period: 'day' });
        applyDirectActions([{ type: 'draw_box', stockCode: a.stockCode, lookbackDays: a.lookbackDays ?? 50 }]);
      } else if (a.type === 'locate_kline_date') {
        locateKlineDate(a.stockCode, a.date);
      } else if (a.type === 'locate_filing') {
        locateFilingParagraph(a.stockCode, a.filingId, a.paragraphId);
      } else if (a.type === 'open_strategy') {
        setActiveStrategyId(a.strategyId);
        setStrategySubTab(a.subTab ?? 'dashboard');
        setActiveModule('strategy');
      }
    },
    [applyDirectActions, locateFilingParagraph, locateKlineDate, selectStock],
  );

  const updateSettings = useCallback((patch: Partial<AppSettings>) => {
    setSettings((prev) => {
      const merged = { ...prev, ...patch };
      return {
        ...merged,
        defaultInitialCapital: Math.max(10000, Math.min(100_000_000, Number(merged.defaultInitialCapital) || 100000)),
        defaultPositionSizePct: Math.max(5, Math.min(100, Number(merged.defaultPositionSizePct) || 20)),
      };
    });
  }, []);

  const resetDemoData = useCallback(() => {
    resetEpochRef.current += 1;
    manualOrders.current.clear();
    scanLock.current = false;
    setIsScanningLedgers(false);
    marketGeneration.current++;
    setLedgerQuotes({});
    activeBacktests.current.clear();
    setBacktestRunStatus({});
    setBacktestRangeByStrategy({});
    localStorage.removeItem(STORAGE_KEY);
    setWatchlists(INITIAL_WATCHLISTS);
    setActiveWatchlistId(INITIAL_WATCHLISTS[0].id);
    setStrategies(INITIAL_STRATEGIES);
    setActiveStrategyId(INITIAL_STRATEGIES[0].id);
    setLedgers(buildInitialLedgers());
    setScanReports({});
    setSignals(buildInitialSignals());
    setAnnotationsByStock(buildInitialAnnotations());
    setNotes(buildInitialNotes());
    setChatMessages(buildInitialChatMessages());
    setBacktestResults({});
    setPreviousBacktestResults({});
    setDraftSession(null);
    setRemovedContextKeys([]);
    // 保留用户的 API Key 避免误伤
    setSettings((prev) => ({ ...DEFAULT_SETTINGS, deepseekApiKey: prev.deepseekApiKey }));
    showToast('已重置为初始工作台配置（您的 API Key 已保留）');
  }, [showToast]);

  const contextValue = useMemo<WorkbenchContextValue>(
    () => ({
      activeModule,
      setActiveModule,
      selectedStockCode,
      selectStock,
      period,
      setPeriod,
      adjustMode,
      setAdjustMode,
      mainOverlays,
      toggleMainOverlay,
      setMainOverlays,
      subIndicator,
      setSubIndicator,
      stockDetailTab,
      setStockDetailTab,
      highlightedFiling,
      locateFilingParagraph,
      focusedKlineDate,
      locateKlineDate,
      selectedRange,
      setSelectedRange,
      showAnnotations,
      setShowAnnotations,
      annotationsByStock,
      addAnnotationsForStock,
      updateBoxAnnotationPrice,
      clearAnnotationsForStock,
      watchlists,
      activeWatchlistId,
      setActiveWatchlistId,
      togglePinInWatchlist,
      addStockToWatchlist,
      removeStockFromWatchlist,
      reorderWatchlistStock,
      createWatchlistGroup,
      renameWatchlistGroup,
      deleteWatchlistGroup,
      strategies,
      activeStrategyId,
      setActiveStrategyId,
      strategySubTab,
      setStrategySubTab,
      backtestRangeByStrategy,
      backtestResults,
      previousBacktestResults,
      backtestRunStatus,
      runBacktestForStrategy,
      updateStrategyRules,
      setStrategyStatus,
      reorderStrategyWidgets,
      triggerStrategyScan,
      triggerScanAllRunning,
      manualSimBuy,
      manualSimSell,
      ledgerQuotes,
      scanReports,
      isScanningLedgers,
      ledgers,
      signals,
      unreadSignalsCount,
      markSignalRead,
      markAllSignalsRead,
      toggleRealFollowOnSignal,
      toggleRealFollowOnPosition,
      updatePositionRealCost,
      updateOrderNote,
      updateSignalNote,
      navigateToSignalEvidence,
      notes,
      addUserNote,
      editUserNote,
      deleteUserNote,
      sidebarOpen,
      setSidebarOpen,
      chatDraftText,
      setChatDraftText,
      focusChatWithTemplate,
      chatMessages,
      clearChatMessages,
      isAgentThinking,
      contextSnapshot,
      removeContextKey,
      restoreAllContextKeys,
      sendChatMessage,
      confirmProposal,
      cancelProposal,
      executeChatAnchor,
      isHarnessEmbedded,
      briefingRevision,
      briefingInput,
      sendToHostChat: onSendToHostChat,
      pendingHostProposals,
      confirmHostProposal,
      dismissHostProposal,
      settings,
      updateSettings,
      resetDemoData,
      toastMessage,
      showToast,
    }),
    [
      activeModule,
      selectedStockCode,
      selectStock,
      period,
      setPeriod,
      adjustMode,
      mainOverlays,
      toggleMainOverlay,
      subIndicator,
      stockDetailTab,
      highlightedFiling,
      locateFilingParagraph,
      focusedKlineDate,
      locateKlineDate,
      selectedRange,
      showAnnotations,
      annotationsByStock,
      addAnnotationsForStock,
      updateBoxAnnotationPrice,
      clearAnnotationsForStock,
      watchlists,
      activeWatchlistId,
      togglePinInWatchlist,
      addStockToWatchlist,
      removeStockFromWatchlist,
      reorderWatchlistStock,
      createWatchlistGroup,
      renameWatchlistGroup,
      deleteWatchlistGroup,
      strategies,
      activeStrategyId,
      strategySubTab,
      backtestRangeByStrategy,
      backtestResults,
      previousBacktestResults,
      backtestRunStatus,
      runBacktestForStrategy,
      updateStrategyRules,
      setStrategyStatus,
      reorderStrategyWidgets,
      triggerStrategyScan,
      triggerScanAllRunning,
      manualSimBuy,
      manualSimSell,
      ledgerQuotes,
      scanReports,
      isScanningLedgers,
      ledgers,
      signals,
      unreadSignalsCount,
      markSignalRead,
      markAllSignalsRead,
      toggleRealFollowOnSignal,
      toggleRealFollowOnPosition,
      updatePositionRealCost,
      updateOrderNote,
      updateSignalNote,
      navigateToSignalEvidence,
      notes,
      addUserNote,
      editUserNote,
      deleteUserNote,
      sidebarOpen,
      chatDraftText,
      focusChatWithTemplate,
      chatMessages,
      clearChatMessages,
      isAgentThinking,
      contextSnapshot,
      removeContextKey,
      restoreAllContextKeys,
      sendChatMessage,
      confirmProposal,
      cancelProposal,
      executeChatAnchor,
      isHarnessEmbedded,
      briefingRevision,
      briefingInput,
      onSendToHostChat,
      pendingHostProposals,
      confirmHostProposal,
      dismissHostProposal,
      settings,
      updateSettings,
      resetDemoData,
      toastMessage,
      showToast,
    ],
  );

  return <WorkbenchContext.Provider value={contextValue}>{children}</WorkbenchContext.Provider>;
};

export function useWorkbench(): WorkbenchContextValue {
  const ctx = useContext(WorkbenchContext);
  if (!ctx) throw new Error('useWorkbench must be used inside WorkbenchProvider');
  return ctx;
}

/** 首页与设置共用轻量状态端点，每分钟校准上海日期和下次档位。 */
export function useBriefingSchedule() {
  const { isHarnessEmbedded, briefingRevision } = useWorkbench();
  const [status, setStatus] = useState<Pick<DailyBriefingEnvelope, 'schedule' | 'nextRun'> | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const writing = useRef(false);
  const version = useRef(0);
  useEffect(() => {
    if (!isHarnessEmbedded) return;
    const controller = new AbortController();
    async function read() {
      if (writing.current) return;
      const request = ++version.current;
      try {
        const res = await fetch('/whaledesk-api/briefing/schedule', { signal: controller.signal });
        if (!res.ok) throw Error();
        const data = await res.json();
        if (!controller.signal.aborted && version.current === request) {
          setStatus(data);
          setError('');
        }
      } catch {
        if (!controller.signal.aborted && version.current === request) setError('暂时无法读取定时配置');
      }
    }
    void read();
    const timer = window.setInterval(read, 60_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [isHarnessEmbedded, briefingRevision]);

  async function update(patch: Partial<BriefingScheduleConfig>) {
    if (!isHarnessEmbedded || !status || writing.current) return;
    writing.current = true;
    version.current++;
    setSaving(true);
    try {
      const res = await fetch('/whaledesk-api/briefing/schedule', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || '保存定时配置失败');
      setStatus(data);
      setError('');
    } catch (e) { setError(e instanceof Error ? e.message : '保存定时配置失败'); }
    finally { writing.current = false; setSaving(false); }
  }
  return { status, saving, update, error };
}
