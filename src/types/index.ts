/**
 * 鲸盘（WhaleDesk）核心领域模型与 DeepSeek Harness 双向协议类型定义
 */

export type ModuleKey = 'home' | 'market' | 'strategy' | 'simulation' | 'settings';

export type ChartPeriod = 'intraday' | 'day' | 'week' | 'month' | '60m';
export type AdjustMode = 'qfq' | 'none';
export type SubIndicator = 'VOL' | 'MACD' | 'KDJ';
export type MainOverlay = 'MA' | 'BOLL';
export type StockDetailTab = 'financial' | 'filings' | 'concepts' | 'notes';
export type BacktestRangeKey = '6m' | '1y' | 'all';

/** 单根日 K 线 / 周期 K 线数据结构 */
export interface KlineBar {
  date: string; // YYYY-MM-DD 或 YYYY-MM-DD HH:mm
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number; // 精确股数
  amount: number; // 成交额（元）
  adjFactor: number; // 前复权因子（1.0 代表最新价口径）
  isLimitUp?: boolean; // 是否一字涨停（买不进）
  isLimitDown?: boolean; // 是否一字跌停（卖不出）
  isSuspended?: boolean; // 是否停牌
}

/** 分时单点数据 */
export interface IntradayPoint {
  time: string; // HH:mm
  price: number;
  avgPrice: number;
  volume: number; // 股数
}

/** 公司公告与财报段落（支持 AI 定位高亮） */
export interface FilingParagraph {
  id: string;
  section: string;
  text: string;
  isKeyMetric?: boolean;
}

export interface StockFiling {
  id: string;
  stockCode: string;
  title: string;
  type: '年报' | '业绩预告' | '业绩快报' | '重大合同' | '分红公告';
  publishDate: string; // 公开日期 YYYY-MM-DD（用于严格无未来函数校验）
  period: string; // 报告期，例如 2025年报 / 2026Q3
  source: string;
  actualProfitGrowth?: number; // 实际归母净利润同比增速（%）
  consensusProfitGrowth?: number | null; // 披露前券商一致预期增速（%），null 表示无覆盖
  forecastUpperGrowth?: number; // 业绩预告上限增速（%）
  paragraphs: FilingParagraph[];
}

/** 即将披露财报日历条目 */
export interface UpcomingFilingEvent {
  stockCode: string;
  stockName: string;
  industry: string;
  expectedDate: string;
  daysLeft: number;
  reportType: string;
  consensusGrowth: number | null;
}

/** A 股标的完整档案 */
export interface StockInfo {
  code: string;
  name: string;
  aliases?: string[]; // 常见简称/别名，便于 AI 与搜索精准识别
  dailyProvisionalDate?:string;
  verifiedFundamentals?: Pick<FinancialSnapshot,'dividendYieldPct'|'consensusGrowthPct'>;
  dailyProvider?: 'tencent'|'sina'|'eastmoney'|'hithink'|'parquet';
  unavailableReason?: string;
  pinyin: string; // 拼音首字母，用于搜索
  exchange: 'SH' | 'SZ';
  board: '主板' | '创业板' | '科创板';
  industry: string;
  concepts: string[];
  isST: boolean;
  isLossMaking: boolean; // 最近一年是否亏损
  isSuspendedToday: boolean; // 当日是否停牌（行情显示 --）
  isLimitUpToday?: boolean; // 当日是否一字涨停
  peTtm: number | null;
  pb: number | null;
  dividendYield: number | null; // 股息率（%）
  revenueGrowth: number | null; // 营收同比（%）
  profitGrowth: number | null; // 归母净利润同比（%）
  consensusProfitGrowth: number | null; // 机构一致预期净利润增速（%），null 表示无券商覆盖
  twoYearHigh: number; // 近两年最高价
  marketCapBillion: number; // 总市值（亿元）
  turnoverRate: number | null; // 换手率（%）
  bars: KlineBar[];
  intraday: IntradayPoint[];
  filings: StockFiling[];
}

/** K 线 AI 标注图形类型（按股票代码独立保存） */
export type AnnotationKind = 'box' | 'hline' | 'marker';

export interface KlineAnnotation {
  id: string;
  stockCode: string;
  kind: AnnotationKind;
  label: string;
  /** box 使用：起止日期与上下沿价格 */
  startDate?: string;
  endDate?: string;
  upperPrice?: number;
  lowerPrice?: number;
  amplitudePct?: number;
  /** hline 使用：水平价格 */
  price?: number;
  /** marker 使用：日期、价位与角色 */
  date?: string;
  markerRole?: 'buy' | 'sell' | 'breakout' | 'stop' | 'event';
  color?: string;
  source?: 'ai' | 'strategy' | 'user';
  createdAt: string;
}

/** 自选分组 */
export interface WatchlistGroup {
  id: string;
  name: string;
  kind: 'manual' | 'strategy';
  strategyId?: string;
  stockCodes: string[];
  pinnedCodes: string[];
}

/** 白话策略类型与结构化规则 */
export type StrategyKind = 'box_breakout' | 'earnings_surprise';
export type StrategyStatus = 'draft' | 'running' | 'paused' | 'archived';
export type ScanFrequency = 'close_daily' | 'intraday_15m';
export type MissingConsensusPolicy = 'skip' | 'use_forecast_or_yoy';

export type StrategyPoolPreset = 'all_a' | 'quality_a' | 'bluechip' | 'watchlist' | 'custom';
export const STRATEGY_BLOCK_KEYS = [
  'profit_positive', 'profit_growth', 'revenue_growth', 'roe', 'dividend_yield', 'consensus_growth', 'low', 'box', 'price', 'vol',
] as const;
export type StrategyBlockKey = typeof STRATEGY_BLOCK_KEYS[number];

export interface FinancialSnapshot {
  code: string;
  name: string;
  source: 'eastmoney';
  reportDate: string;
  reportLabel: string;
  noticeDate: string | null;
  parentNetProfit: number | null; // 归母净利润（元）
  profitYoyPct: number | null;
  revenueYoyPct: number | null;
  dividendYieldPct?: number | null;
  consensusGrowthPct?: number | null;
  ratingOrgNum?: number | null;
  ratingBuyNum?: number | null;
  ratingAddNum?: number | null;
  targetPriceMin?: number | null;
  targetPriceMax?: number | null;
  epsActualYear?: number | null;
  epsForecastYear?: number | null;
  epsForecast?: number | null;
  industry?: string | null;
  concepts?: string[];
  roePct: number | null; // 加权 ROE（%）
}

export interface StrategyRules {
  /** 选股池 */
  industries: string[]; // 空数组表示全行业
  excludeST: boolean;
  excludeLoss: boolean;
  excludeChiNext?: boolean;
  poolPreset?: StrategyPoolPreset;
  customPoolCodes?: string[];
  disabledBlocks?: StrategyBlockKey[];
  minProfitGrowthPct?: number | null;
  minRevenueGrowthPct?: number | null;
  minDividendYieldPct?: number | null;
  minConsensusGrowthPct?: number | null;
  minRoePct?: number | null;

  /** 形态类规则（如老登低位横盘） */
  minDrawdownFrom2YHighPct?: number; // 距近2年高点回撤 >= X%
  boxLookbackDays?: number; // 连续横盘交易日数，例如 50
  maxBoxAmplitudePct?: number; // 横盘箱体最大振幅 <= X%
  breakoutVolumeRatio?: number; // 放量突破倍数（相对 5 日均量）

  /** 事件/财报类规则（如年报业绩超预期） */
  minSurprisePct?: number; // 实际增速超机构一致预期 >= X 个百分点
  missingConsensusPolicy?: MissingConsensusPolicy;
  fallbackMinYoyPct?: number; // 缺失预期时的兜底同比增速阈值
  skipLimitUpBuy?: boolean; // 开盘一字涨停买不进则放弃

  /** 卖出与风控 */
  holdingTradingDays?: number; // 固定持有交易日数，例如 20（约1个月）
  stopLossPct: number; // 止损比例（%）
  takeProfitDrawdownPct?: number; // 止盈触发后的回撤止盈比例（%）
  takeProfitTriggerPct?: number; // 启动移动止盈的盈利门槛（%）

  /** 仓位与盯盘 */
  initialCapital: number; // 策略独立虚拟本金（元）
  positionSizePct: number; // 单只买入比例（%），默认 20
  maxPositions: number; // 最大同时持仓只数，默认 5
  fillPriceMode: 'close' | 'next_open' | 'trigger';
  scanFrequency: ScanFrequency;
}

export interface ArchivedLedgerSnapshot {
  archivedAt: string;
  initialCapital: number;
  finalValue: number;
  finalReturnPct: number;
  closedWinRatePct: number;
  closedTrades: number;
  maxDrawdownPct: number;
  cash: number;
  positionsCount: number;
  ordersCount: number;
  equityHistory: { date: string; totalValue: number; returnPct: number; hs300Pct: number | null }[];
}

export interface StrategyVersionSnapshot {
  version: number;
  updatedAt: string;
  summary: string;
  rules: StrategyRules;
  archivedLedger?: ArchivedLedgerSnapshot;
}

export type DashboardWidgetId =
  | 'box_mini_wall'
  | 'breakout_radar'
  | 'box_positions'
  | 'earnings_calendar'
  | 'surprise_rank'
  | 'holding_countdown';

export interface Strategy {
  id: string;
  name: string;
  rawIdea: string; // 用户最初说的糙话
  kind: StrategyKind;
  status: StrategyStatus;
  version: number;
  rules: StrategyRules;
  versionHistory: StrategyVersionSnapshot[];
  /** 动态专属看板组件排布 */
  dashboardWidgets: DashboardWidgetId[];
  createdAt: string;
  updatedAt: string;
  lastScanAt?: string;
}

/** 选股命中单条结果 */
export interface ScreenHit {
  stockCode: string;
  stockName: string;
  industry: string;
  latestPrice: number | null;
  changePct: number | null;
  volumeRatio: number;
  drawdownPct: number;
  boxUpper?: number;
  boxLower?: number;
  boxDays?: number;
  boxAmplitudePct?: number;
  distToBreakoutPct?: number; // 距箱体上沿百分比，负值或接近0代表临近/已突破
  breakoutDate?: string;
  actualGrowth?: number;
  consensusGrowth?: number | null;
  surprisePct?: number | null;
  filingId?: string;
  filingQuote?: string;
  filingDate?: string;
  matchReason: string;
}

/** 回测单笔交易 */
export interface BacktestTrade {
  id: string;
  stockCode: string;
  stockName: string;
  buyDate: string;
  buyPrice: number;
  sellDate: string;
  sellPrice: number;
  buySignalDate?: string;
  sellSignalDate?: string;
  returnPct: number;
  holdingDays: number;
  buyReason: string;
  sellReason: string;
  skippedLimitUp?: boolean;
}

/** 回测结果 */
export interface BacktestResult {
  strategyId: string;
  strategyVersion: number;
  rangeKey: BacktestRangeKey;
  rangeLabel: string;
  startDate: string;
  endDate: string;
  totalTrades: number;
  openPositionsCount?: number;
  winRatePct: number;
  avgReturnPct: number;
  cumulativeReturnPct: number;
  benchmarkReturnPct: number; // 沪深300同期收益
  excessReturnPct: number; // 相对沪深300超额收益
  maxDrawdownPct: number;
  equityCurve: { date: string; strategyPct: number; hs300Pct: number }[];
  trades: BacktestTrade[];
  bestTrades: BacktestTrade[];
  worstTrades: BacktestTrade[];
  generatedAt: string;
  marketData?: {
    provider:'tencent'; adjustment:'none'; execution:'next-session-open'; fees:boolean;
    omittedFilters:string[];
    coverage:{code:string;name:string;availableDays:number;missing:string[];suspended:string[]}[];
  };
}

/** 模拟盘持仓 */
export interface SimPosition {
  id: string;
  strategyId: string;
  strategyVersion: number;
  stockCode: string;
  stockName: string;
  buyDate: string;
  buyPrice: number;
  shares: number;
  buyFee: number; // 买入佣金成本（用于精确计算平仓净盈亏）
  peakPrice: number; // 持仓以来最高收盘价（用于移动止盈监控）
  stopLossPrice: number;
  boxLower?: number;
  targetSellDaysLeft?: number; // 固定持有天数策略的倒计时
  realFollowed: boolean; // 用户是否勾选「我实盘也跟了」
  realCostPrice?: number;
  buyReason: string;
}

/** 模拟盘历史成交记录 */
export interface SimOrder {
  id: string;
  strategyId: string;
  strategyVersion: number;
  stockCode: string;
  stockName: string;
  side: 'buy' | 'sell';
  date: string;
  price: number;
  shares: number;
  amount: number;
  fee: number;
  status: 'filled' | 'skipped_no_cash' | 'skipped_limit_up' | 'pending_limit_down';
  reason: string;
  pnlAmount?: number;
  pnlPct?: number;
  realFollowed?: boolean;
  note?: string;
}

/** 策略独立模拟账本 */
export interface StrategyLedger {
  strategyId: string;
  initialCapital: number;
  cash: number;
  positions: SimPosition[];
  orders: SimOrder[];
  equityHistory: { date: string; totalValue: number; returnPct: number; hs300Pct: number | null }[];
}

/** 统一信号中心条目 */
export interface SignalItem {
  id: string;
  strategyId: string;
  strategyName: string;
  stockCode: string;
  stockName: string;
  kind: 'buy' | 'sell' | 'stop_loss' | 'countdown_due' | 'system';
  title: string;
  evidenceText: string;
  triggerPrice?: number;
  triggerDate: string;
  createdAt: string;
  read: boolean;
  realFollowed: boolean; // 实盘跟单标记
  isUrgent: boolean; // 实盘已跟单触发卖出/止损时升级强提醒
  filingId?: string;
  filingParagraphId?: string;
  note?: string;
}

/** 个人个股/交易复盘笔记 */
export interface UserNote {
  id: string;
  stockCode: string;
  relatedOrderId?: string;
  relatedSignalId?: string;
  content: string;
  createdAt: string;
}

/** DeepSeek Harness 读屏上下文快照 */
export interface WorkspaceContextSnapshot {
  activeModule: ModuleKey;
  stockCode: string;
  stockName: string;
  period: ChartPeriod;
  adjustMode: AdjustMode;
  selectedRange?: { startDate: string; endDate: string; barsCount: number };
  activeTab: StockDetailTab;
  activeFilingId?: string;
  activeFilingTitle?: string;
  activeStrategyId?: string;
  activeStrategyName?: string;
  /** 策略工坊当前子页 */
  strategySubTab?: 'dashboard' | 'card' | 'screen' | 'backtest';
  /** 首页当前选中的自选分组名与成分股摘要 */
  activeWatchlistName?: string;
  activeWatchlistStocks?: string[];
  /** 模拟盘页当前持仓与未读信号摘要 */
  simulationSummary?: {
    totalPositions: number;
    positionNames: string[];
    unreadSignals: number;
  };
  removedContextKeys: string[]; // 用户点击×临时移除的上下文
}

/** 待用户确认的写入操作提案（遵守“看图直接做、改数据先预览确认”铁规） */
export type PendingProposalKind =
  | 'create_watchlist_group'
  | 'create_strategy'
  | 'update_strategy_rules'
  | 'toggle_strategy_status';

export interface PendingProposal {
  id: string;
  kind: PendingProposalKind;
  title: string;
  description: string;
  diffLines: string[];
  payload: Record<string, unknown>;
  status: 'pending' | 'confirmed' | 'cancelled';
}

/** DeepSeek 对话里的可点击定位锚点 */
export interface ChatAnchor {
  label: string;
  action:
    | { type: 'locate_kline_date'; stockCode: string; date: string }
    | { type: 'locate_filing'; stockCode: string; filingId: string; paragraphId: string }
    | { type: 'open_stock'; stockCode: string }
    | { type: 'open_stock_filings'; stockCode: string }
    | { type: 'draw_box'; stockCode: string; lookbackDays?: number }
    | { type: 'open_strategy'; strategyId: string; subTab?: 'card' | 'screen' | 'backtest' | 'dashboard' };
}

/** 多轮白话追问里的快速选项按钮 */
export interface ChatQuickOption {
  label: string;
  replyText: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  executedTools?: string[]; // 已直接执行的看图/高亮类动作提示标签
  anchors?: ChatAnchor[];
  quickOptions?: ChatQuickOption[];
  proposal?: PendingProposal;
}

/** 系统设置与数据源状态 */
export interface AppSettings {
  theme: 'dark' | 'light';
  colorScheme: 'cn' | 'intl'; // cn: 红涨绿跌, intl: 绿涨红跌
  enableFees: boolean; // 模拟盘是否计入佣金印花税
  defaultInitialCapital: number;
  defaultPositionSizePct: number;
  notifyInApp: boolean;
  notifyHarness: boolean;
  quietHoursEnabled: boolean;
  hostSupportsBackground: boolean; // 演示开关：模拟 Harness 是否支持后台驻留
  deepseekApiKey: string;
  deepseekBaseUrl: string;
  deepseekModel: string;
}
