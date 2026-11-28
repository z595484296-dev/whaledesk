import type {
  AppSettings,
  ChatMessage,
  KlineAnnotation,
  SignalItem,
  Strategy,
  StrategyLedger,
  StrategyRules,
  UserNote,
  WatchlistGroup,
} from '../types';

export const DEFAULT_SETTINGS: AppSettings = {
  theme: 'dark',
  colorScheme: 'cn',
  enableFees: true,
  defaultInitialCapital: 100000,
  defaultPositionSizePct: 20,
  notifyInApp: true,
  notifyHarness: true,
  quietHoursEnabled: false,
  hostSupportsBackground: false,
  deepseekApiKey: '',
  deepseekBaseUrl: 'https://api.deepseek.com',
  deepseekModel: 'deepseek-chat',
};

export const INITIAL_WATCHLISTS: WatchlistGroup[] = [
  {
    id: 'grp-core',
    name: '核心自选',
    kind: 'manual',
    stockCodes: ['600011', '600900', '600660', '300760', '000725'],
    pinnedCodes: ['600011'],
  },
  {
    id: 'grp-laodeng',
    name: '老登观察池',
    kind: 'strategy',
    strategyId: 'strat-laodeng',
    stockCodes: ['600011', '600886', '600900', '601398', '601088', '600887', '600023'],
    pinnedCodes: ['600011'],
  },
];

/** 仅供历史公司业绩预告回测与底层引擎单测复用的模板（不出现在工作台默认策略列表中） */
export const LEGACY_EARNINGS_TEMPLATE: Strategy = {
  id: 'strat-earnings',
  name: '年报超预期拿一个月',
  rawIdea: '找一些年报业绩超预期的公司，公布后次日买入，固定拿一个月（20个交易日）后卖出。',
  kind: 'earnings_surprise',
  status: 'running',
  version: 1,
  rules: {
    industries: [],
    excludeST: true,
    excludeLoss: true,
    excludeChiNext: false,
    minSurprisePct: 15,
    missingConsensusPolicy: 'skip',
    fallbackMinYoyPct: 30,
    skipLimitUpBuy: true,
    holdingTradingDays: 20,
    stopLossPct: 10,
    initialCapital: 100000,
    positionSizePct: 20,
    maxPositions: 5,
    fillPriceMode: 'next_open',
    scanFrequency: 'close_daily',
  },
  versionHistory: [
    {
      version: 1,
      updatedAt: '2026-10-20 16:05',
      summary: '初版规则：正式年报净利超一致预期≥15pct（无预期跳过），次日开盘买、满20交易日卖、10%止损',
      rules: {
        industries: [],
        excludeST: true,
        excludeLoss: true,
        excludeChiNext: false,
        minSurprisePct: 15,
        missingConsensusPolicy: 'skip',
        fallbackMinYoyPct: 30,
        skipLimitUpBuy: true,
        holdingTradingDays: 20,
        stopLossPct: 10,
        initialCapital: 100000,
        positionSizePct: 20,
        maxPositions: 5,
        fillPriceMode: 'next_open',
        scanFrequency: 'close_daily',
      },
    },
  ],
  dashboardWidgets: ['earnings_calendar', 'surprise_rank', 'holding_countdown'],
  createdAt: '2026-10-20',
  updatedAt: '2026-10-20',
};

// V4 迁移只接受旧版出厂规则，后续调整默认配置时保留这份快照。
export const FULL_A_V4_PREVIOUS_RULES = {
  'strat-laodeng': {
    poolPreset: 'bluechip',
    industries: [],
    excludeST: true,
    excludeLoss: true,
    excludeChiNext: false,
    minDrawdownFrom2YHighPct: 30,
    boxLookbackDays: 50,
    maxBoxAmplitudePct: 15,
    breakoutVolumeRatio: 1.5,
    skipLimitUpBuy: true,
    stopLossPct: 5,
    takeProfitTriggerPct: 20,
    takeProfitDrawdownPct: 5,
    initialCapital: 100000,
    positionSizePct: 20,
    maxPositions: 5,
    fillPriceMode: 'close',
    scanFrequency: 'intraday_15m',
  },
  'strat-dividend-box': {
    poolPreset: 'bluechip',
    industries: [],
    excludeST: true,
    excludeLoss: true,
    excludeChiNext: true,
    minRoePct: 10,
    minDrawdownFrom2YHighPct: 10,
    boxLookbackDays: 45,
    maxBoxAmplitudePct: 16,
    breakoutVolumeRatio: 1.3,
    skipLimitUpBuy: true,
    stopLossPct: 6,
    takeProfitTriggerPct: 15,
    takeProfitDrawdownPct: 4,
    initialCapital: 100000,
    positionSizePct: 25,
    maxPositions: 4,
    fillPriceMode: 'close',
    scanFrequency: 'close_daily',
  },
  'strat-growth-breakout': {
    poolPreset: 'quality_a',
    disabledBlocks: ['low'],
    industries: [],
    excludeST: true,
    excludeLoss: true,
    excludeChiNext: false,
    minProfitGrowthPct: 20,
    minRevenueGrowthPct: 15,
    minRoePct: 12,
    minDrawdownFrom2YHighPct: 0,
    boxLookbackDays: 25,
    maxBoxAmplitudePct: 18,
    breakoutVolumeRatio: 1.6,
    skipLimitUpBuy: true,
    stopLossPct: 8,
    takeProfitTriggerPct: 25,
    takeProfitDrawdownPct: 6,
    initialCapital: 100000,
    positionSizePct: 20,
    maxPositions: 5,
    fillPriceMode: 'close',
    scanFrequency: 'intraday_15m',
  },
  'strat-high-roe-value': {
    poolPreset: 'quality_a',
    industries: [],
    excludeST: true,
    excludeLoss: true,
    excludeChiNext: false,
    minProfitGrowthPct: 5,
    minRoePct: 15,
    minDrawdownFrom2YHighPct: 15,
    boxLookbackDays: 60,
    maxBoxAmplitudePct: 18,
    breakoutVolumeRatio: 1.3,
    skipLimitUpBuy: true,
    stopLossPct: 6,
    takeProfitTriggerPct: 20,
    takeProfitDrawdownPct: 5,
    initialCapital: 100000,
    positionSizePct: 20,
    maxPositions: 5,
    fillPriceMode: 'close',
    scanFrequency: 'close_daily',
  },
} satisfies Record<string, StrategyRules>;

const LAODENG_RULES: StrategyRules = {
  ...FULL_A_V4_PREVIOUS_RULES['strat-laodeng'], poolPreset: 'all_a', minDividendYieldPct: 2,
};
const DIVIDEND_BOX_RULES: StrategyRules = {
  ...FULL_A_V4_PREVIOUS_RULES['strat-dividend-box'], poolPreset: 'all_a', minDividendYieldPct: 3,
};
const GROWTH_BREAKOUT_RULES: StrategyRules = {
  ...FULL_A_V4_PREVIOUS_RULES['strat-growth-breakout'], poolPreset: 'all_a',
};
const HIGH_ROE_VALUE_RULES: StrategyRules = {
  ...FULL_A_V4_PREVIOUS_RULES['strat-high-roe-value'], poolPreset: 'all_a', minConsensusGrowthPct: 5,
};

/** 全部为真实腾讯日 K + 东方财富实时财报驱动的策略（不含任何演示样本策略） */
export const INITIAL_STRATEGIES: Strategy[] = [
  {
    id: 'strat-laodeng',
    name: '老登低位横盘建仓',
    rawIdea: '从全 A 本地库找股息率 TTM 至少 2%、回调充分且长期横盘的股票，放量突破箱体上沿再买，按规则止损。',
    kind: 'box_breakout',
    status: 'running',
    version: 1,
    rules: LAODENG_RULES,
    versionHistory: [
      {
        version: 1,
        updatedAt: '2026-10-15 15:10',
        summary: '全 A 本地库，股息率 TTM ≥2%，排除 ST 和亏损股，近 2 年回撤 ≥30%，50 日箱体振幅 ≤15%，放量 1.5 倍突破上沿',
        rules: LAODENG_RULES,
      },
    ],
    dashboardWidgets: ['box_mini_wall', 'breakout_radar', 'box_positions'],
    createdAt: '2026-10-15',
    updatedAt: '2026-10-15',
  },
  {
    id: 'strat-dividend-box',
    name: '红利蓝筹窄幅筑底',
    rawIdea: '从全 A 本地库找股息率 TTM 至少 3%、ROE 至少 10% 的股票，排除创业板。回调充分、45 日箱体振幅不超过 16%，放量 1.3 倍突破上沿时建仓。',
    kind: 'box_breakout',
    status: 'running',
    version: 1,
    rules: DIVIDEND_BOX_RULES,
    versionHistory: [
      {
        version: 1,
        updatedAt: '2026-11-28 11:20',
        summary: '全 A 本地库，股息率 TTM ≥3%，ROE ≥10%，排除创业板，近 2 年回撤 ≥10%，45 日箱体振幅 ≤16%，放量 1.3 倍突破上沿',
        rules: DIVIDEND_BOX_RULES,
      },
    ],
    dashboardWidgets: ['box_mini_wall', 'breakout_radar', 'box_positions'],
    createdAt: '2026-11-28',
    updatedAt: '2026-11-28',
  },
  {
    id: 'strat-growth-breakout',
    name: '绩优高成长右侧突破',
    rawIdea: '从全 A 本地库找净利同比增长至少 20%、营收同比增长至少 15%、ROE 至少 12% 的股票。近 25 日横盘蓄势后，放量 1.6 倍突破箱体上沿时买入。',
    kind: 'box_breakout',
    status: 'running',
    version: 1,
    rules: GROWTH_BREAKOUT_RULES,
    versionHistory: [
      {
        version: 1,
        updatedAt: '2026-11-28 11:20',
        summary: '全 A 本地库，净利同比 ≥20%，营收同比 ≥15%，ROE ≥12%，25 日箱体振幅 ≤18%，放量 1.6 倍突破上沿',
        rules: GROWTH_BREAKOUT_RULES,
      },
    ],
    dashboardWidgets: ['breakout_radar', 'box_mini_wall', 'box_positions'],
    createdAt: '2026-11-28',
    updatedAt: '2026-11-28',
  },
  {
    id: 'strat-high-roe-value',
    name: '全A高ROE稳健蓄势',
    rawIdea: '从全 A 本地库找加权 ROE 至少 15%、归母净利同比增长和机构一致预期每股收益增速均至少 5% 的股票。近 2 年回撤至少 15%，60 日箱体振幅不超过 18%，放量 1.3 倍突破上沿时建仓。',
    kind: 'box_breakout',
    status: 'running',
    version: 1,
    rules: HIGH_ROE_VALUE_RULES,
    versionHistory: [
      {
        version: 1,
        updatedAt: '2026-11-28 11:20',
        summary: '全 A 本地库，ROE ≥15%，归母净利同比 ≥5%，机构一致预期每股收益增速 ≥5%，近 2 年回撤 ≥15%，60 日箱体振幅 ≤18%，放量 1.3 倍突破上沿',
        rules: HIGH_ROE_VALUE_RULES,
      },
    ],
    dashboardWidgets: ['box_mini_wall', 'breakout_radar', 'box_positions'],
    createdAt: '2026-11-28',
    updatedAt: '2026-11-28',
  },
  {
    id: 'strat-watchlist-radar',
    name: '自选池短线箱体雷达',
    rawIdea: '专门盯我手动添加的自选股，不卡业绩和深跌门槛，只要近20个交易日横盘振幅≤14%并放量1.4倍向上突破就第一时间提示。',
    kind: 'box_breakout',
    status: 'paused',
    version: 1,
    rules: {
      poolPreset: 'watchlist',
      disabledBlocks: ['low', 'profit_positive', 'profit_growth', 'revenue_growth', 'roe'],
      industries: [],
      excludeST: true,
      excludeLoss: false,
      excludeChiNext: false,
      minDrawdownFrom2YHighPct: 0,
      boxLookbackDays: 20,
      maxBoxAmplitudePct: 14,
      breakoutVolumeRatio: 1.4,
      skipLimitUpBuy: true,
      stopLossPct: 5,
      takeProfitTriggerPct: 12,
      takeProfitDrawdownPct: 4,
      initialCapital: 100000,
      positionSizePct: 20,
      maxPositions: 5,
      fillPriceMode: 'close',
      scanFrequency: 'intraday_15m',
    },
    versionHistory: [
      {
        version: 1,
        updatedAt: '2026-11-28 11:20',
        summary: '初版规则：我的手动自选池 + 20日短箱体振幅≤14% + 放量1.4倍突破提醒 + 5%止损',
        rules: {
          poolPreset: 'watchlist',
          disabledBlocks: ['low', 'profit_positive', 'profit_growth', 'revenue_growth', 'roe'],
          industries: [],
          excludeST: true,
          excludeLoss: false,
          excludeChiNext: false,
          minDrawdownFrom2YHighPct: 0,
          boxLookbackDays: 20,
          maxBoxAmplitudePct: 14,
          breakoutVolumeRatio: 1.4,
          skipLimitUpBuy: true,
          stopLossPct: 5,
          takeProfitTriggerPct: 12,
          takeProfitDrawdownPct: 4,
          initialCapital: 100000,
          positionSizePct: 20,
          maxPositions: 5,
          fillPriceMode: 'close',
          scanFrequency: 'intraday_15m',
        },
      },
    ],
    dashboardWidgets: ['box_mini_wall', 'breakout_radar', 'box_positions'],
    createdAt: '2026-11-28',
    updatedAt: '2026-11-28',
  },
];

export function buildInitialLedgers(): Record<string, StrategyLedger> {
  return Object.fromEntries(INITIAL_STRATEGIES.map(({ id, rules }) => [id, {
    strategyId: id, initialCapital: rules.initialCapital, cash: rules.initialCapital,
    positions: [], orders: [], equityHistory: [],
  }]));
}

export function buildInitialSignals(): SignalItem[] {
  return [];
}

export function buildInitialAnnotations(): Record<string, KlineAnnotation[]> {
  return {};
}

export const INITIAL_NOTES: UserNote[] = [];
export function buildInitialNotes(): UserNote[] {
  return [];
}

export const INITIAL_MESSAGES: ChatMessage[] = [
  {
    id: 'msg-welcome',
    role: 'assistant',
    content:
      '可以按当前盘面查行情、画箱体或起草策略。修改自选和策略前，会先请你确认。',
    createdAt: '',
    quickOptions: [
      { label: '📐 把当前股票的横盘箱体画在 K 线上', replyText: '帮我看看这只票算不算低位横盘，把箱体画在K线上' },
      { label: '查看当前股票的公告', replyText: '查看当前股票的公告原文' },
      { label: '💡 说一句糙话：起草一个新策略', replyText: '最近很多老登股都在低位了，我想找一批横盘比较久的股票建仓' },
      { label: '📊 帮我看看哪条策略模拟盘最赚钱', replyText: '帮我对比一下现在哪条策略模拟盘最赚钱' },
    ],
  },
];

export function buildInitialChatMessages(): ChatMessage[] {
  return INITIAL_MESSAGES.map((m) => ({ ...m, quickOptions: m.quickOptions ? [...m.quickOptions] : undefined }));
}
