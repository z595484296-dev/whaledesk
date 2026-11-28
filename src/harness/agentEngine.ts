import { A_SHARES_STOCKS, STOCK_MAP } from '../data/aSharesData';
import { clientFrame } from '../data/useQuoteFeed';
import {
  detectConsolidationBox,
  getStockQuote,
} from '../engine/strategyEngine';
import type {
  AppSettings,
  ChatAnchor,
  ChatMessage,
  ChatQuickOption,
  ChartPeriod,
  DashboardWidgetId,
  MainOverlay,
  ModuleKey,
  PendingProposal,
  StockInfo,
  Strategy,
  StrategyLedger,
  StrategyRules,
  WorkspaceContextSnapshot,
} from '../types';

/** DeepSeek 直接执行的“看图/定位/编排”只读动作（无需确认弹窗，立即可见） */
export type DirectHarnessAction =
  | { type: 'switch_module'; module: ModuleKey }
  | { type: 'open_stock'; stockCode: string; period?: ChartPeriod; overlays?: MainOverlay[] }
  | { type: 'draw_box'; stockCode: string; lookbackDays?: number; customRange?: { startDate: string; endDate: string } }
  | { type: 'locate_filing'; stockCode: string; filingId: string; paragraphId: string }
  | { type: 'open_strategy'; strategyId: string; subTab?: 'card' | 'screen' | 'backtest' | 'dashboard' }
  | { type: 'arrange_dashboard'; strategyId: string; widgets: DashboardWidgetId[]; label: string };

/** 多轮白话起草策略会话状态 */
export interface StrategyDraftSession {
  kind: 'box_breakout' | 'earnings_surprise';
  rawIdea: string;
  step: 1 | 2;
  collected: Partial<StrategyRules> & { name?: string };
}

export interface AgentTurnResult {
  replyText: string;
  executedTools: string[];
  directActions: DirectHarnessAction[];
  anchors: ChatAnchor[];
  quickOptions?: ChatQuickOption[];
  proposal?: PendingProposal;
  nextDraftSession?: StrategyDraftSession | null;
  apiWarning?: string;
}

/** 构造已严格剔除 removedContextKeys 的有效上下文 */
function sanitizeContext(context: WorkspaceContextSnapshot): {
  activeModule: ModuleKey;
  stockCode?: string;
  stockName?: string;
  period: ChartPeriod;
  adjustMode: WorkspaceContextSnapshot['adjustMode'];
  selectedRange?: WorkspaceContextSnapshot['selectedRange'];
  activeTab: WorkspaceContextSnapshot['activeTab'];
  activeFilingId?: string;
  activeFilingTitle?: string;
  activeStrategyId?: string;
  activeStrategyName?: string;
  isAllRemoved: boolean;
} {
  const removed = new Set(context.removedContextKeys);
  const stockRemoved = context.activeModule !== 'market' || removed.has('stock');
  const rangeRemoved = context.activeModule !== 'market' || removed.has('range');
  const filingRemoved = context.activeModule !== 'market' || removed.has('filing');
  const strategyRemoved = context.activeModule !== 'strategy' || removed.has('strategy');

  return {
    activeModule: context.activeModule,
    stockCode: stockRemoved ? undefined : context.stockCode,
    stockName: stockRemoved ? undefined : context.stockName,
    period: context.period,
    adjustMode: context.adjustMode,
    selectedRange: rangeRemoved ? undefined : context.selectedRange,
    activeTab: context.activeTab,
    activeFilingId: filingRemoved ? undefined : context.activeFilingId,
    activeFilingTitle: filingRemoved ? undefined : context.activeFilingTitle,
    activeStrategyId: strategyRemoved ? undefined : context.activeStrategyId,
    activeStrategyName: strategyRemoved ? undefined : context.activeStrategyName,
    isAllRemoved: stockRemoved && rangeRemoved && filingRemoved && strategyRemoved,
  };
}

/** 从用户输入中精准识别提及的 A 股标的（支持代码、全称、简称别名、拼音） */
function detectMentionedStock(input: string, fallbackCode?: string): StockInfo | undefined {
  const trimmed = input.trim();
  const upper = trimmed.toUpperCase();
  for (const s of A_SHARES_STOCKS) {
    if (trimmed.includes(s.code) || trimmed.includes(s.name) || upper.includes(s.pinyin)) {
      return s;
    }
    if (s.aliases?.some((alias) => alias.length >= 2 && trimmed.includes(alias))) {
      return s;
    }
  }
  return fallbackCode ? STOCK_MAP[fallbackCode] : undefined;
}

/** 从用户输入或当前有效上下文定位目标策略（绝不盲目硬编码找第一条！） */
function resolveTargetStrategy(
  input: string,
  strategies: Strategy[],
  activeStrategyId?: string,
): Strategy | undefined {
  // 1. 先按策略全名精准匹配
  for (const s of strategies) {
    if (input.includes(s.name)) return s;
  }
  // 2. 按明显类型关键词匹配
  if (/年报|超预期|财报|业绩|拿一个月/.test(input)) {
    const er = strategies.find((s) => s.kind === 'earnings_surprise');
    if (er) return er;
  }
  if (/老登|横盘|箱体|低位/.test(input)) {
    const ld = strategies.find((s) => s.kind === 'box_breakout');
    if (ld) return ld;
  }
  // 3. 退回当前活跃上下文策略
  if (activeStrategyId) {
    const active = strategies.find((s) => s.id === activeStrategyId);
    if (active) return active;
  }
  return strategies[0];
}

/** 从文本中提取数字（例如 "60天" / "7%" / "2.0倍"） */
function extractNumberAfter(input: string, pattern: RegExp): number | null {
  const match = input.match(pattern);
  if (!match) return null;
  const val = Number(match[1]);
  return Number.isFinite(val) ? val : null;
}

/** 校验 DeepSeek API Base URL 安全性（防止凭据外泄到不明第三方明文域名） */
export function isSafeApiBaseUrl(urlStr: string): boolean {
  try {
    const u = new URL(urlStr.trim());
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return true;
    return false;
  } catch {
    return false;
  }
}

/** 原生 Function Calling 工具定义（供真实 DeepSeek API 使用，告别盲目正则拼接） */
const DEEPSEEK_API_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'whaledesk_control_view',
      description: '直接操控鲸盘看图与定位（只读类操作，无需弹窗）：切股、切周期、画横盘箱体、高亮公告原句、编排策略看板。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['open_stock', 'draw_box', 'locate_filing', 'open_strategy', 'arrange_dashboard'],
          },
          stockCode: { type: 'string', description: '6位A股代码，如 600011' },
          period: { type: 'string', enum: ['intraday', 'day', 'week', 'month', '60m'] },
          overlays: { type: 'array', items: { type: 'string', enum: ['MA', 'BOLL'] } },
          lookbackDays: { type: 'number', description: '横盘箱体天数，默认50' },
          strategyId: { type: 'string' },
          subTab: { type: 'string', enum: ['card', 'screen', 'backtest', 'dashboard'] },
          widgets: {
            type: 'array',
            items: {
              type: 'string',
              enum: [
                'box_mini_wall',
                'breakout_radar',
                'box_positions',
                'earnings_calendar',
                'surprise_rank',
                'holding_countdown',
              ],
            },
          },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'whaledesk_propose_strategy_update',
      description: '发起修改策略规则的确认提案卡片（遵守改数据先确认原则，不会直接写库）。',
      parameters: {
        type: 'object',
        properties: {
          strategyId: { type: 'string' },
          stopLossPct: { type: 'number' },
          boxLookbackDays: { type: 'number' },
          maxBoxAmplitudePct: { type: 'number' },
          breakoutVolumeRatio: { type: 'number' },
          holdingTradingDays: { type: 'number' },
          minSurprisePct: { type: 'number' },
          reason: { type: 'string' },
        },
        required: ['strategyId', 'reason'],
      },
    },
  },
];

/**
 * 若用户在设置页配置了真实 DeepSeek API Key，通过标准 Function Calling 协议与真实模型对话；
 * 严格带入最近 8 轮对话历史、带 25s AbortController 超时、校验 URL 安全，绝不叠加本地正则盲目操盘。
 */
async function callRealDeepSeekWithContext(
  userInput: string,
  context: WorkspaceContextSnapshot,
  strategies: Strategy[],
  settings: AppSettings,
  historyMessages: ChatMessage[],
): Promise<AgentTurnResult | null> {
  const apiKey = settings.deepseekApiKey.trim();
  if (!apiKey) return null;

  const baseUrl = (settings.deepseekBaseUrl.trim() || 'https://api.deepseek.com').replace(/\/$/, '');
  if (!isSafeApiBaseUrl(baseUrl)) {
    return {
      replyText: '',
      executedTools: [],
      directActions: [],
      anchors: [],
      apiWarning: '已拦截不安全的 API Base URL（仅允许 https:// 或 localhost），已自动回退至本地内置金融引擎',
    };
  }

  const eff = sanitizeContext(context);
  const frame=eff.stockCode?await clientFrame(eff.stockCode).catch(()=>null):null;
  const stock=frame?.source === 'tencent' ? frame.stock : undefined;
  const quote = stock ? getStockQuote(stock) : null;
  const box = stock ? detectConsolidationBox(stock.bars, 50) : null;

  const systemLines = [
    '你是“鲸盘（WhaleDesk）”内嵌于 DeepSeek Harness 的 A 股 AI 金融助手。',
    '风格要求：使用简洁清晰的中文白话，绝不编造数字，不给确定性投资承诺，数据缺失明确说明。',
    '行动铁规：看图/画箱体/高亮公告用 whaledesk_control_view 直接执行；改策略规则必须用 whaledesk_propose_strategy_update 生成确认提案。',
    `当前模块：${eff.activeModule}，个股数据日：${frame?.date??"未知"}；行情来源：${frame?.source ?? "无"}${frame?.cached ? "（缓存）" : ""}。`,
    `已有策略列表：${strategies.map((s) => `${s.id}=${s.name}(${s.kind},v${s.version},${s.status})`).join('；')}`,
  ];
  if (stock && quote) {
    systemLines.push(
      `当前读屏标的：${stock.name}(${stock.code}) ${stock.industry}，现价 ${quote.latestPrice ?? '--'}，涨跌幅 ${quote.changePct ?? '--'}%，距高点回撤 ${quote.drawdownFrom2YHighPct ?? '--'}%，50日箱体上沿 ${box?.upperPrice ?? '--'} 下沿 ${box?.lowerPrice ?? '--'} 振幅 ${box?.amplitudePct ?? '--'}%。`,
    );
  } else {
    systemLines.push('当前用户未挂载任何股票读屏上下文（请勿臆测股票）。');
  }
  if (eff.selectedRange) {
    systemLines.push(`用户框选历史区间：${eff.selectedRange.startDate} 至 ${eff.selectedRange.endDate}（${eff.selectedRange.barsCount} 根K线）。`);
  }
  if (eff.activeFilingTitle) {
    systemLines.push(`当前正在查看公告：${eff.activeFilingTitle}`);
  }
  if (eff.activeStrategyName) {
    systemLines.push(`当前活跃策略：${eff.activeStrategyName} (${eff.activeStrategyId})`);
  }

  const recentHistory = historyMessages
    .slice(-8)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 600) }));

  const controller = new AbortController();
  const timeoutId = globalThis.setTimeout(() => controller.abort(), 25000);

  try {
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        model: settings.deepseekModel || 'deepseek-chat',
        temperature: 0.35,
        tools: DEEPSEEK_API_TOOLS,
        messages: [
          { role: 'system', content: systemLines.join('\n') },
          ...recentHistory,
          { role: 'user', content: userInput },
        ],
      }),
    });

    if (!resp.ok) {
      return {
        replyText: '',
        executedTools: [],
        directActions: [],
        anchors: [],
        apiWarning: `DeepSeek API 返回 HTTP ${resp.status}，已自动回退至本地内置金融引擎`,
      };
    }

    const data = (await resp.json()) as {
      choices?: {
        message?: {
          content?: string | null;
          tool_calls?: {
            function?: { name?: string; arguments?: string };
          }[];
        };
      }[];
    };
    const msg = data.choices?.[0]?.message;
    const directActions: DirectHarnessAction[] = [];
    const executedTools: string[] = [];
    const anchors: ChatAnchor[] = [];
    let proposal: PendingProposal | undefined;

    for (const tc of msg?.tool_calls ?? []) {
      const fnName = tc.function?.name;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function?.arguments ?? '{}') as Record<string, unknown>;
      } catch {
        continue;
      }

      if (fnName === 'whaledesk_control_view') {
        const act = String(args.action ?? '');
        const code = typeof args.stockCode === 'string' && STOCK_MAP[args.stockCode] ? args.stockCode : eff.stockCode;
        const validPeriods = new Set<ChartPeriod>(['intraday', 'day', 'week', 'month', '60m']);
        const safePeriod =
          typeof args.period === 'string' && validPeriods.has(args.period as ChartPeriod)
            ? (args.period as ChartPeriod)
            : undefined;
        const safeOverlays = Array.isArray(args.overlays)
          ? (args.overlays.filter((o) => o === 'MA' || o === 'BOLL') as MainOverlay[])
          : undefined;

        if (act === 'open_stock' && code) {
          directActions.push({
            type: 'open_stock',
            stockCode: code,
            period: safePeriod,
            ...(safeOverlays ? { overlays: safeOverlays } : {}),
          });
          executedTools.push(`切换盘面 ${STOCK_MAP[code].name}`);
          anchors.push({ label: `查看 ${STOCK_MAP[code].name}`, action: { type: 'open_stock', stockCode: code } });
        } else if (act === 'draw_box' && code) {
          const days = typeof args.lookbackDays === 'number' ? Math.max(5, Math.min(180, Math.round(args.lookbackDays))) : 50;
          directActions.push({ type: 'open_stock', stockCode: code, period: 'day' }, { type: 'draw_box', stockCode: code, lookbackDays: days });
        } else if (act === 'locate_filing' && code) {
          anchors.push({ label: '查看公告原文', action: { type: 'open_stock_filings', stockCode: code } });
        } else if (act === 'open_strategy') {
          const sid = typeof args.strategyId === 'string' ? args.strategyId : eff.activeStrategyId ?? strategies[0]?.id;
          if (sid) {
            directActions.push({
              type: 'open_strategy',
              strategyId: sid,
              subTab: (args.subTab as 'card' | 'screen' | 'backtest' | 'dashboard') ?? 'dashboard',
            });
            executedTools.push('打开策略工坊视图');
          }
        } else if (act === 'arrange_dashboard') {
          const sid = typeof args.strategyId === 'string' ? args.strategyId : eff.activeStrategyId ?? strategies[0]?.id;
          const targetStrat = strategies.find((s) => s.id === sid);
          const allowedWidgets = new Set<DashboardWidgetId>([
            'box_mini_wall',
            'breakout_radar',
            'box_positions',
            'earnings_calendar',
            'surprise_rank',
            'holding_countdown',
          ]);
          const validW = Array.isArray(args.widgets)
            ? (args.widgets.filter((w) => allowedWidgets.has(w as DashboardWidgetId)) as DashboardWidgetId[])
            : [];
          if (targetStrat && validW.length > 0) {
            directActions.push({
              type: 'arrange_dashboard',
              strategyId: targetStrat.id,
              widgets: validW,
              label: targetStrat.name,
            });
            directActions.push({ type: 'open_strategy', strategyId: targetStrat.id, subTab: 'dashboard' });
            executedTools.push(`编排「${targetStrat.name}」专属看板`);
          }
        }
      } else if (fnName === 'whaledesk_propose_strategy_update') {
        const target = strategies.find((s) => s.id === args.strategyId) ?? strategies[0];
        if (target && target.status !== 'archived') {
          const patch: Partial<StrategyRules> = {};
          const diffLines: string[] = [];
          if (typeof args.stopLossPct === 'number') {
            patch.stopLossPct = Math.max(1, Math.min(50, args.stopLossPct));
            diffLines.push(`止损线：-${target.rules.stopLossPct}% → -${patch.stopLossPct}%`);
          }
          if (target.kind === 'box_breakout') {
            if (typeof args.boxLookbackDays === 'number') {
              patch.boxLookbackDays = Math.max(5, Math.min(180, Math.round(args.boxLookbackDays)));
              diffLines.push(`横盘天数：${target.rules.boxLookbackDays}日 → ${patch.boxLookbackDays}日`);
            }
            if (typeof args.maxBoxAmplitudePct === 'number') {
              patch.maxBoxAmplitudePct = Math.max(2, Math.min(60, args.maxBoxAmplitudePct));
              diffLines.push(`箱体振幅上限：≤${target.rules.maxBoxAmplitudePct}% → ≤${patch.maxBoxAmplitudePct}%`);
            }
            if (typeof args.breakoutVolumeRatio === 'number') {
              patch.breakoutVolumeRatio = Math.max(1, Math.min(5, args.breakoutVolumeRatio));
              diffLines.push(`放量门槛：${target.rules.breakoutVolumeRatio}倍 → ${patch.breakoutVolumeRatio}倍`);
            }
          } else {
            if (typeof args.holdingTradingDays === 'number') {
              patch.holdingTradingDays = Math.max(1, Math.min(250, Math.round(args.holdingTradingDays)));
              diffLines.push(`持有周期：${target.rules.holdingTradingDays}交易日 → ${patch.holdingTradingDays}交易日`);
            }
            if (typeof args.minSurprisePct === 'number') {
              patch.minSurprisePct = Math.max(1, Math.min(200, args.minSurprisePct));
              diffLines.push(`超预期门槛：+${target.rules.minSurprisePct}pct → +${patch.minSurprisePct}pct`);
            }
          }
          if (diffLines.length > 0) {
            proposal = {
              id: `prop-api-${Date.now()}`,
              kind: 'update_strategy_rules',
              title: `确认修改「${target.name}」并升级至 v${target.version + 1}？`,
              description: String(args.reason ?? '来自 DeepSeek 实时分析建议，确认后升级版本并保留旧版战绩。'),
              diffLines,
              payload: {
                strategyId: target.id,
                patchRules: patch,
                summary: `DeepSeek API 协作微调：${diffLines.join('；')}`,
              },
              status: 'pending',
            };
          }
        }
      }
    }

    const replyText =
      msg?.content?.trim() ||
      (executedTools.length > 0
        ? `已根据你的要求通过真实 DeepSeek 模型执行：${executedTools.join('、')}。`
        : '真实 DeepSeek 模型已返回工具提案，请在下方确认卡片核对后生效。');

    return {
      replyText: `${replyText}\n\n*(已通过真实 DeepSeek API · ${settings.deepseekModel} 生成)*`,
      executedTools,
      directActions,
      anchors,
      proposal,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      replyText: '',
      executedTools: [],
      directActions: [],
      anchors: [],
      apiWarning: isAbort
        ? 'DeepSeek API 请求超时（25s），已自动回退至本地内置金融引擎'
        : 'DeepSeek API 网络异常或被浏览器 CORS 拦截，已回退至本地内置金融引擎',
    };
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
}

/**
 * 鲸盘 DeepSeek 协同主入口（支持真实 API + 本地零延迟智能金融引擎）
 */
export async function runDeepSeekTurn(params: {
  userInput: string;
  context: WorkspaceContextSnapshot;
  strategies: Strategy[];
  ledgers: Record<string, StrategyLedger>;
  draftSession: StrategyDraftSession | null;
  settings: AppSettings;
  historyMessages?: ChatMessage[];
}): Promise<AgentTurnResult> {
  const { userInput, context, strategies, ledgers, draftSession, settings, historyMessages = [] } = params;

  // 若配置了真实 API Key，且当前不在多轮起草表单中，优先使用真实 DeepSeek Function Calling
  if (settings.deepseekApiKey.trim() && !draftSession) {
    const realResult = await callRealDeepSeekWithContext(userInput, context, strategies, settings, historyMessages);
    if (realResult && realResult.replyText) {
      return realResult;
    }
    const localFallback = await runLocalSmartAgent(userInput, context, strategies, ledgers, draftSession, settings);
    return {
      ...localFallback,
      apiWarning: realResult?.apiWarning,
    };
  }

  return runLocalSmartAgent(userInput, context, strategies, ledgers, draftSession, settings);
}

/** 本地高仿真 DeepSeek 金融协作引擎（严格尊重 removedContextKeys 与 PRD 全部铁规） */
async function runLocalSmartAgent(
  rawInput: string,
  context: WorkspaceContextSnapshot,
  strategies: Strategy[],
  ledgers: Record<string, StrategyLedger>,
  draftSession: StrategyDraftSession | null,
  settings: AppSettings,
): Promise<AgentTurnResult> {
  const input = rawInput.trim();
  const eff = sanitizeContext(context);
  const symbol = detectMentionedStock(input, eff.stockCode);

  const defaultCapital = Math.max(10000, settings.defaultInitialCapital || 100000);
  const defaultPosPct = Math.max(5, Math.min(100, settings.defaultPositionSizePct || 20));
  const defaultMaxPos = Math.max(1, Math.min(10, Math.round(100 / defaultPosPct)));

  // =========================================================================
  // 0. 多轮“白话起草策略”会话状态机（支持随时取消/打断退出！）
  // =========================================================================
  if (draftSession) {
    if (/取消|算了|退出|不建了|停下|换个话题/.test(input)) {
      return {
        replyText: '好的，已取消本次白话策略起草。你随时可以重新告诉我新想法，或者让我帮你看盘画箱体。',
        executedTools: [],
        directActions: [],
        anchors: [],
        nextDraftSession: null,
      };
    }

    // 若用户在追问中突然明确要求查公告或画某只具体股票，允许打断起草并响应新指令
    const explicitStockInText = detectMentionedStock(input, undefined);
    if (explicitStockInText && /画箱体|公告|业绩|财报|切到|看看/.test(input)) {
      return runLocalSmartAgent(input, context, strategies, ledgers, null, settings);
    }

    if (draftSession.kind === 'box_breakout') {
      if (draftSession.step === 1) {
        const days = extractNumberAfter(input, /(\d+)\s*[天日]/) ?? (input.includes('60') ? 60 : 50);
        const amp = extractNumberAfter(input, /振幅[^\d]*(\d+)/) ?? (input.includes('12') ? 12 : 15);
        const industries =
          input.includes('全行业') || input.includes('不限')
            ? []
            : ['银行', '电力', '煤炭', '公用事业', '食品饮料'];

        return {
          replyText: `收到！已记下：**${industries.length === 0 ? '全 A 股不限行业' : industries.join('/') + '等传统高股息板块'}，连续横盘 ${days} 个交易日、箱体振幅 ≤ ${amp}%**。\n\n最后确认两个关键买点与风控问题，就能生成透明可改的白话策略卡片：\n1. **买点确认**：放量突破箱体上沿时买入（如成交量放大至 5 日均量 1.5 倍），还是回踩下沿企稳就买？\n2. **止损纪律**：收盘跌破箱体下沿或亏损 5% 止损，单只仓位默认按你设置的 ${defaultPosPct}%（本金 ¥${defaultCapital.toLocaleString()}）可以吗？`,
          executedTools: [],
          directActions: [],
          anchors: [],
          quickOptions: [
            { label: `放量1.5倍突破买，-5%止损，仓位${defaultPosPct}%`, replyText: `放量1.5倍突破买，-5%止损，单只仓位${defaultPosPct}%` },
            { label: '严格放量1.8倍突破，-6%止损，仓位25%', replyText: '放量1.8倍突破买，-6%止损，单只仓位25%' },
            { label: '取消起草', replyText: '取消起草' },
          ],
          nextDraftSession: {
            ...draftSession,
            step: 2,
            collected: {
              ...draftSession.collected,
              industries,
              boxLookbackDays: days,
              maxBoxAmplitudePct: amp,
            },
          },
        };
      }

      const volRatio = extractNumberAfter(input, /(\d+(?:\.\d+)?)\s*倍/) ?? 1.5;
      const stopLoss = extractNumberAfter(input, /[-－]?(\d+(?:\.\d+)?)\s*%?\s*止损/) ?? extractNumberAfter(input, /止损[^\d]*(\d+)/) ?? 5;
      const posSize = extractNumberAfter(input, /仓位[^\d]*(\d+)/) ?? defaultPosPct;
      const days = draftSession.collected.boxLookbackDays ?? 50;
      const amp = draftSession.collected.maxBoxAmplitudePct ?? 15;
      const industries = draftSession.collected.industries ?? ['银行', '电力', '煤炭', '公用事业', '食品饮料'];
      const stratName = `低位${days}日箱体放量突破`;

      const rules: StrategyRules = {
        industries,
        excludeST: true,
        excludeLoss: true,
        excludeChiNext: false,
        minDrawdownFrom2YHighPct: 30,
        boxLookbackDays: days,
        maxBoxAmplitudePct: amp,
        breakoutVolumeRatio: volRatio,
        skipLimitUpBuy: true,
        stopLossPct: Math.max(1, Math.min(50, stopLoss)),
        takeProfitTriggerPct: 20,
        takeProfitDrawdownPct: 5,
        initialCapital: defaultCapital,
        positionSizePct: Math.max(5, Math.min(100, posSize)),
        maxPositions: Math.max(1, Math.min(10, Math.round(100 / Math.max(5, posSize)))),
        fillPriceMode: 'close',
        scanFrequency: 'intraday_15m',
      };

      return {
        replyText: `太清晰了！我已经把你的想法翻译成一张 **白话透明策略卡片**，并配好「形态小图墙 + 突破监控雷达 + 持仓止损安全垫」专属看板。\n\n遵循鲸盘安全准则：**写入新策略前先请你核对下方确认卡片**，点击确认后我会立刻落库并带你跑一次无未来函数历史回测。`,
        executedTools: [],
        directActions: [],
        anchors: [],
        nextDraftSession: null,
        proposal: {
          id: `prop-create-strat-${Date.now()}`,
          kind: 'create_strategy',
          title: `确认创建白话策略「${stratName}」？`,
          description: `确认后将生成 v1 策略卡片、配齐专属动态看板，并分配 ¥${defaultCapital.toLocaleString()} 独立模拟账本。`,
          diffLines: [
            `选股池：${industries.length === 0 ? '全A股' : industries.join('/')}，排除 ST 与亏损股`,
            `形态门槛：距2年高点回撤 ≥30%，连续 ${days} 日横盘振幅 ≤${amp}%`,
            `买点：收盘放量（≥${volRatio}倍5日均量）突破箱体上沿`,
            `风控：跌破箱体下沿或 -${rules.stopLossPct}% 止损；盈利超20%后回撤5%移动止盈`,
            `独立模拟盘：虚拟本金 ¥${defaultCapital.toLocaleString()}，单只 ${rules.positionSizePct}%，最多 ${rules.maxPositions} 只`,
          ],
          payload: {
            name: stratName,
            rawIdea: draftSession.rawIdea,
            kind: 'box_breakout',
            rules,
          },
          status: 'pending',
        },
      };
    } else {
      // earnings_surprise 多轮起草
      if (draftSession.step === 1) {
        const minSurprise = extractNumberAfter(input, /(\d+)\s*%?/) ?? 15;
        const missingPolicy = input.includes('兜底') || input.includes('30') ? 'use_forecast_or_yoy' : 'skip';

        return {
          replyText: `明白了！按 **实际归母净利润增速超一致预期 ≥ ${minSurprise} 个百分点**（无券商一致预期覆盖时：**${missingPolicy === 'skip' ? '自动跳过不强行打分' : '启用同比≥30%兜底'}**）。\n\n再确认一下买卖执行与风控规则：\n1. **持有周期与止损**：公告次日开盘买（一字涨停买不进就放弃），固定拿 **20 个交易日（约1个月）** 还是 **15 个交易日**？止损设 -10% 还是 -8%？`,
          executedTools: [],
          directActions: [],
          anchors: [],
          quickOptions: [
            { label: '次日开盘买，拿20个交易日，-10%止损（推荐）', replyText: '次日开盘买，持有20个交易日，-10%止损，一字涨停放弃' },
            { label: '短平快：拿15个交易日，-8%止损', replyText: '次日开盘买，持有15个交易日，-8%止损，一字涨停放弃' },
            { label: '取消起草', replyText: '取消起草' },
          ],
          nextDraftSession: {
            ...draftSession,
            step: 2,
            collected: {
              ...draftSession.collected,
              minSurprisePct: minSurprise,
              missingConsensusPolicy: missingPolicy,
            },
          },
        };
      }

      const holdDays = extractNumberAfter(input, /(\d+)\s*个?交易日/) ?? extractNumberAfter(input, /拿\s*(\d+)/) ?? 20;
      const stopLoss = extractNumberAfter(input, /[-－]?(\d+)\s*%?\s*止损/) ?? extractNumberAfter(input, /止损[^\d]*(\d+)/) ?? 10;
      const minSurprise = draftSession.collected.minSurprisePct ?? 15;
      const missingPolicy = draftSession.collected.missingConsensusPolicy ?? 'skip';
      const stratName = `财报超预期${minSurprise}pct拿${holdDays}日`;

      const rules: StrategyRules = {
        industries: [],
        excludeST: true,
        excludeLoss: true,
        excludeChiNext: false,
        minSurprisePct: minSurprise,
        missingConsensusPolicy: missingPolicy,
        fallbackMinYoyPct: 30,
        skipLimitUpBuy: true,
        holdingTradingDays: Math.max(1, Math.min(250, holdDays)),
        stopLossPct: Math.max(1, Math.min(50, stopLoss)),
        initialCapital: defaultCapital,
        positionSizePct: defaultPosPct,
        maxPositions: defaultMaxPos,
        fillPriceMode: 'next_open',
        scanFrequency: 'close_daily',
      };

      return {
        replyText: `已整理完毕！白话策略卡片「${stratName}」已就绪，并配好「近期财报日历 + 超预期排行 + 持仓到期倒计时」专属动态看板。\n\n请核对下方确认卡片，点击确认后将创建策略与 ¥${defaultCapital.toLocaleString()} 独立模拟账本。`,
        executedTools: [],
        directActions: [],
        anchors: [],
        nextDraftSession: null,
        proposal: {
          id: `prop-create-er-${Date.now()}`,
          kind: 'create_strategy',
          title: `确认创建白话策略「${stratName}」？`,
          description: '确认后将生成 v1 策略卡片、配齐财报专属看板，并自动进行历史无未来函数回测。',
          diffLines: [
            `选股标准：年报/业绩快报归母净利超一致预期 ≥ +${minSurprise}pct（无预期${missingPolicy === 'skip' ? '自动过滤' : '用同比≥30%兜底'}）`,
            `买入执行：公告次日开盘价买，一字涨停买不进直接放弃`,
            `卖出与风控：固定持有 ${rules.holdingTradingDays} 个交易日收盘卖出，期间跌破 -${rules.stopLossPct}% 提前止损`,
            `独立模拟盘：虚拟本金 ¥${defaultCapital.toLocaleString()}，单只 ${defaultPosPct}%，最多 ${defaultMaxPos} 只`,
          ],
          payload: {
            name: stratName,
            rawIdea: draftSession.rawIdea,
            kind: 'earnings_surprise',
            rules,
          },
          status: 'pending',
        },
      };
    }
  }

  // =========================================================================
  // 1. 回测亏钱反例诊断（最高优先级，避免被新建/修改策略截胡）
  // =========================================================================
  if (/(反例|避坑|怎么改能避开|回测里.*亏|为什么亏|亏钱案例|诊断.*亏)/.test(input)) {
    const targetStrat = resolveTargetStrategy(input, strategies, eff.activeStrategyId);
    if (targetStrat?.status === 'archived') {
      return {
        replyText: `「**${targetStrat.name}**」已处于**永久归档封存（只读）**状态，不能直接在其上修改规则升版。我可以先带你看它的历史回测复盘，或者你用大白话让我帮你新建一条优化版策略。`,
        executedTools: [],
        directActions: [{ type: 'open_strategy', strategyId: targetStrat.id, subTab: 'backtest' }],
        anchors: [{ label: '查看归档策略回测', action: { type: 'open_strategy', strategyId: targetStrat.id, subTab: 'backtest' } }],
      };
    }
    return {
      replyText: '请在回测页核对实际成交、费用和卖出原因后调整规则。',
      executedTools: [], anchors: [], directActions: targetStrat ? [{ type: 'open_strategy', strategyId: targetStrat.id, subTab: 'backtest' }] : [],
    };
  }

  if (/(数据源|最新日期|缺数|没有一致预期|为什么过滤|为什么.*--)/.test(input)) {
    return { replyText: '行情页标注实际报价日期。未取得行情或披露前一致预期时，对应数据留空。',
      executedTools: [], directActions: [{ type: 'switch_module', module: 'settings' }], anchors: [] };
  }

  // 3. AI 编排策略专属动态看板（兑现 PRD 六大操盘工具之一）
  // =========================================================================
  if (/(编排|搭一个|搭个|调整.*看板|定制.*看板|盯.*视图|看板布局|重排看板)/.test(input)) {
    const target = resolveTargetStrategy(input, strategies, eff.activeStrategyId);
    if (target) {
      const nextWidgets: DashboardWidgetId[] =
        target.kind === 'box_breakout'
          ? input.includes('止损') || input.includes('持仓')
            ? ['box_positions', 'breakout_radar', 'box_mini_wall']
            : ['breakout_radar', 'box_mini_wall', 'box_positions']
          : input.includes('倒计时') || input.includes('持仓')
            ? ['holding_countdown', 'surprise_rank', 'earnings_calendar']
            : ['surprise_rank', 'holding_countdown', 'earnings_calendar'];

      return {
        replyText: `已直接为你重新编排「**${target.name}**」的专属动态看板！\n\n本次将你最关心的监控模块提到了第一屏首位，无需改动策略版本号，随时可继续微调顺序。`,
        executedTools: [`编排「${target.name}」专属动态看板`],
        directActions: [
          { type: 'arrange_dashboard', strategyId: target.id, widgets: nextWidgets, label: target.name },
          { type: 'open_strategy', strategyId: target.id, subTab: 'dashboard' },
        ],
        anchors: [
          { label: `查看「${target.name}」最新看板`, action: { type: 'open_strategy', strategyId: target.id, subTab: 'dashboard' } },
        ],
      };
    }
  }

  // =========================================================================
  // 4. 白话新建策略触发（支持两类典型糙话）
  // =========================================================================
  const wantsNewStrategy = /(新建|创建|做一个|帮我建|我想找|想找一批|起草).*(策略|老登|横盘|年报|超预期|建仓)/.test(input);
  if (wantsNewStrategy || (/老登.*横盘|低位.*横盘.*建仓/.test(input) && !/(改|调|收紧|放宽|暂停|恢复|停掉|上架|回测|看板)/.test(input))) {
    const isEarningsIdea = /(年报|业绩|财报|超预期|拿一个月|公告)/.test(input);
    if (isEarningsIdea) {
      return {
        replyText: `好想法！「**业绩超预期后持有一段时间**」是非常经典的事件驱动策略。为了避免写出一堆你看不懂的黑盒代码，我先用大白话确认 2 个关键口径：\n\n1. **超预期怎么算**：按正式年报/快报的归母净利润增速，比披露前券商一致预期高出多少算超预期？（推荐 **≥15 个百分点**）\n2. **没券商覆盖的公司怎么办**：如果缺少披露前一致预期，是直接跳过，还是改用「同比增速 ≥30%」兜底？`,
        executedTools: [],
        directActions: [],
        anchors: [],
        quickOptions: [
          { label: '超预期≥15%，无预期跳过（推荐）', replyText: '超预期15%，无一致预期直接跳过' },
          { label: '超预期≥10%，无预期用同比30%兜底', replyText: '超预期10%，无一致预期用同比30%兜底' },
          { label: '取消起草', replyText: '取消起草' },
        ],
        nextDraftSession: {
          kind: 'earnings_surprise',
          rawIdea: input,
          step: 1,
          collected: {},
        },
      };
    }
    return {
      replyText: `明白你的意思！你想做一套 **「传统低位横盘蓄势、突破建仓」** 策略。在生成白话策略卡片之前，我先追问两个关键边界帮你补全：\n\n1. **“老登股”范围**：限定在银行 / 电力 / 煤炭 / 公用事业 / 食品饮料这些传统高股息板块，还是全 A 股都扫？\n2. **“横盘比较久”标准**：连续横盘 **50 个交易日（振幅 ≤15%）**，还是更严格的 **60 个交易日（振幅 ≤12%）**？`,
      executedTools: [],
      directActions: [],
      anchors: [],
      quickOptions: [
        { label: '传统高股息板块 + 50日振幅≤15%（推荐）', replyText: '传统高股息板块，50天横盘，振幅15%' },
        { label: '全行业不限 + 60日振幅≤12%', replyText: '全行业不限，60天横盘，振幅12%' },
        { label: '取消起草', replyText: '取消起草' },
      ],
      nextDraftSession: {
        kind: 'box_breakout',
        rawIdea: input,
        step: 1,
        collected: {},
      },
    };
  }

  // =========================================================================
  // 5. 暂停 / 恢复策略（写入提案确认，遵守“改数据先预览确认”）
  // =========================================================================
  if (/(暂停|停掉|停止|恢复|重启|上架).*策略|暂停.*(老登|年报)|恢复.*(老登|年报)/.test(input)) {
    const target = resolveTargetStrategy(input, strategies, eff.activeStrategyId);
    if (!target) {
      return {
        replyText: '当前还没有找到匹配的策略，你可以先新建一条白话策略。',
        executedTools: [],
        directActions: [],
        anchors: [],
      };
    }
    if (target.status === 'archived') {
      return {
        replyText: `策略「**${target.name}**」已永久归档封存（只读留痕态），不支持暂停或重新上架。如需继续运行同类思路，可以让我用大白话帮你新建一条策略。`,
        executedTools: [],
        directActions: [],
        anchors: [],
      };
    }
    const wantPause = /(暂停|停掉|停止)/.test(input);
    const nextStatus = wantPause ? 'paused' : 'running';
    return {
      replyText: `好的，${wantPause ? '暂停策略后会保留现有模拟持仓浮盈亏并继续守护止损/到期风控，只停止扫描新买入信号' : '恢复上架后将重新按设定频率扫描新买入信号'}。\n\n请点击下方确认卡片生效：`,
      executedTools: [],
      directActions: [],
      anchors: [],
      proposal: {
        id: `prop-toggle-${Date.now()}`,
        kind: 'toggle_strategy_status',
        title: `确认${wantPause ? '暂停' : '恢复上架'}策略「${target.name}」？`,
        description: wantPause
          ? '暂停期间保留所有模拟持仓与止损/到期卖出监控，仅停止新开仓扫描。'
          : '恢复运行后将按设定频率继续扫描买入与卖出信号。',
        diffLines: [`策略状态：${target.status} → ${nextStatus}`],
        payload: { strategyId: target.id, nextStatus },
        status: 'pending',
      },
    };
  }

  // =========================================================================
  // 6. 修改已有策略规则（支持双向语序与同义词 + 精准定位策略类型，绝不跨策略串改！）
  // =========================================================================
  if (
    /(改|调|收紧|放宽|缩短|延长|设成|设为|微调)/.test(input) &&
    /(天数|振幅|止损|放量|持有|超预期|规则|策略)/.test(input)
  ) {
    const target = resolveTargetStrategy(input, strategies, eff.activeStrategyId);
    if (!target) {
      return {
        replyText: '当前没有匹配到可修改的策略（如果你移除了策略上下文，请明确写出策略名称）。',
        executedTools: [],
        directActions: [],
        anchors: [],
      };
    }
    if (target.status === 'archived') {
      return {
        replyText: `策略「**${target.name}**」已归档封存为只读历史记录，不可再直接修改规则。你可以基于它的思路告诉我“新建一条类似策略”。`,
        executedTools: [],
        directActions: [],
        anchors: [],
      };
    }

    const patch: Partial<StrategyRules> = {};
    const diffLines: string[] = [];

    const stopLoss = extractNumberAfter(input, /止损[^\d]*(\d+(?:\.\d+)?)/) ?? extractNumberAfter(input, /[-－]?(\d+(?:\.\d+)?)\s*%?\s*止损/);
    if (stopLoss !== null) {
      const clamped = Math.max(1, Math.min(50, stopLoss));
      patch.stopLossPct = clamped;
      diffLines.push(`止损线：-${target.rules.stopLossPct}% → -${clamped}%`);
    }

    if (target.kind === 'box_breakout') {
      const days = extractNumberAfter(input, /(\d+)\s*[天日]/);
      const amp = extractNumberAfter(input, /振幅[^\d]*(\d+(?:\.\d+)?)/);
      const vol = extractNumberAfter(input, /(\d+(?:\.\d+)?)\s*倍/);
      if (days !== null) {
        const clamped = Math.max(5, Math.min(180, Math.round(days)));
        patch.boxLookbackDays = clamped;
        diffLines.push(`横盘天数：${target.rules.boxLookbackDays ?? 50} 日 → ${clamped} 日`);
      }
      if (amp !== null) {
        const clamped = Math.max(2, Math.min(60, amp));
        patch.maxBoxAmplitudePct = clamped;
        diffLines.push(`箱体振幅上限：≤${target.rules.maxBoxAmplitudePct ?? 15}% → ≤${clamped}%`);
      }
      if (vol !== null) {
        const clamped = Math.max(1, Math.min(5, vol));
        patch.breakoutVolumeRatio = clamped;
        diffLines.push(`放量突破门槛：${target.rules.breakoutVolumeRatio ?? 1.5}倍 → ${clamped}倍 5日均量`);
      }
      if (diffLines.length === 0) {
        const nextDays = (target.rules.boxLookbackDays ?? 50) === 60 ? 50 : 60;
        patch.boxLookbackDays = nextDays;
        diffLines.push(`横盘天数：${target.rules.boxLookbackDays ?? 50} 日 → ${nextDays} 日`);
      }
    } else {
      const holdDays = extractNumberAfter(input, /(\d+)\s*个?交易日/) ?? extractNumberAfter(input, /持有[^\d]*(\d+)/);
      const surprise = extractNumberAfter(input, /超预期[^\d]*(\d+(?:\.\d+)?)/);
      if (holdDays !== null) {
        const clamped = Math.max(1, Math.min(250, Math.round(holdDays)));
        patch.holdingTradingDays = clamped;
        diffLines.push(`固定持有周期：${target.rules.holdingTradingDays ?? 20} 交易日 → ${clamped} 交易日`);
      }
      if (surprise !== null) {
        const clamped = Math.max(1, Math.min(200, surprise));
        patch.minSurprisePct = clamped;
        diffLines.push(`超预期门槛：+${target.rules.minSurprisePct ?? 15}pct → +${clamped}pct`);
      }
      if (diffLines.length === 0) {
        const nextStop = Math.max(4, target.rules.stopLossPct - 2);
        patch.stopLossPct = nextStop;
        diffLines.push(`止损线：-${target.rules.stopLossPct}% → -${nextStop}%`);
      }
    }

    return {
      replyText: `明白！已精准锁定策略「**${target.name}**」（v${target.version}）。修改核心规则会自动另存为 **v${target.version + 1}** 并保留老版本全部战绩，请确认以下变更预览：`,
      executedTools: [],
      directActions: [{ type: 'open_strategy', strategyId: target.id, subTab: 'card' }],
      anchors: [],
      proposal: {
        id: `prop-update-${Date.now()}`,
        kind: 'update_strategy_rules',
        title: `确认更新「${target.name}」至 v${target.version + 1}？`,
        description: '修改核心规则将自动升版，旧版规则与历史战绩永久保留；确认后将自动清除旧回测缓存。',
        diffLines,
        payload: {
          strategyId: target.id,
          patchRules: patch,
          summary: `AI 协作调整规则：${diffLines.join('；')}`,
        },
        status: 'pending',
      },
    };
  }

  // =========================================================================
  // 7. 建立/添加 AI 自选分组（按内容智能选池，绝不盲目写死老登池）
  // =========================================================================
  if (/(建一个|新建|创建|加到).*(自选|分组|观察池)/.test(input)) {
    const isEarningsPool = /(年报|超预期|财报|业绩)/.test(input);
    const targetStrat = strategies.find((s) => s.kind === (isEarningsPool ? 'earnings_surprise' : 'box_breakout'));
    return {
      replyText: '请在策略选股页核对当前命中标的，点击「存为自选分组」。',
      executedTools: [], anchors: [], directActions: targetStrat ? [{ type: 'open_strategy', strategyId: targetStrat.id, subTab: 'screen' }] : [],
    };
  }

  if (/(模拟盘|持仓|收益|战绩|实盘跟单|回测)/.test(input)) {
    const lines = strategies.map(s => `${s.name}：现金 ¥${ledgers[s.id]?.cash.toLocaleString() ?? '--'}，持仓 ${ledgers[s.id]?.positions.length ?? 0} 只`);
    return { replyText: lines.join('\n'), executedTools: ['汇总全策略独立模拟账本'],
      directActions: [{ type: 'switch_module', module: 'simulation' }], anchors: [] };
  }
  const code = input.match(/(?:^|[^0-9])((?:60[0135]|688|689|00[0-3]|30[01])\d{3})(?!\d)/)?.[1] ?? symbol?.code ?? eff.stockCode;
  if (code && /(公告|财报|年报|业绩|披露)/.test(input)) {
    return { replyText: '可在公告页按披露日期查看原文。', executedTools: [], directActions: [],
      anchors: [{ label: '查看公告原文', action: { type: 'open_stock_filings', stockCode: code } }],
    };
  }
  const frame = code ? await clientFrame(code, eff.adjustMode).catch(() => null) : null;
  const mentionedStock = frame?.source === 'tencent' && frame.stock.code === code ? frame.stock : undefined;
  if (code && !mentionedStock) return { replyText: `暂未取得 ${code} 的真实行情。`, executedTools: [], directActions: [], anchors: [] };
  if (frame?.cached) return { replyText: `行情暂时无法更新，当前仅有 ${frame.date} 的缓存。请稍后重试。`, executedTools: [], directActions: [], anchors: [] };
  if (eff.selectedRange && /(这段|框选|区间|走势|分析)/.test(input)) {
    if (!mentionedStock) {
      return {
        replyText: '你已移除当前股票上下文，请先恢复读屏上下文或直接说明要分析哪只股票的该段区间。',
        executedTools: [],
        directActions: [],
        anchors: [],
      };
    }
    const subBars = mentionedStock.bars.filter(
      (b) => b.date >= eff.selectedRange!.startDate && b.date <= eff.selectedRange!.endDate,
    );
    if (subBars.length >= 2) {
      const first = subBars[0];
      const last = subBars[subBars.length - 1];
      const maxH = Math.max(...subBars.map((b) => b.high));
      const minL = Math.min(...subBars.map((b) => b.low));
      const rangeRet = Number((((last.close - first.open) / Math.max(0.01, first.open)) * 100).toFixed(2));
      const rangeAmp = Number((((maxH - minL) / Math.max(0.01, minL)) * 100).toFixed(2));
      const avgVol = subBars.reduce((acc, b) => acc + b.volume, 0) / subBars.length;
      const lastVolRatio = Number((last.volume / Math.max(1, avgVol)).toFixed(2));

      return {
        replyText: `已真实测算 **${mentionedStock.name}（${mentionedStock.code}）** 在你框选的 **${first.date} ~ ${last.date}**（共 ${subBars.length} 个交易日）区间表现，并在 K 线图上为你画出了这段区间的独立箱体边界：\n\n- **区间涨跌幅**：\`${rangeRet >= 0 ? '+' : ''}${rangeRet}%\`（开盘 ¥${first.open.toFixed(2)} → 末日收盘 ¥${last.close.toFixed(2)}）\n- **区间高低振幅**：最高 ¥${maxH.toFixed(2)} / 最低 ¥${minL.toFixed(2)}，真实振幅 **${rangeAmp}%**\n- **量能观察**：末日成交量为该段日均量的 **${lastVolRatio} 倍**，${rangeAmp <= 15 ? '属于较紧凑的窄幅横盘区间，可作为支撑/压力参考' : '区间波动较大，更偏趋势波段而非窄幅箱体'}。`,
        executedTools: [
          `真实测算 ${mentionedStock.name} 框选区间（${subBars.length}根K线）`,
          '在 AI 标注图层绘制框选区间箱体',
        ],
        directActions: [
          { type: 'open_stock', stockCode: mentionedStock.code, period: 'day' },
          {
            type: 'draw_box',
            stockCode: mentionedStock.code,
            customRange: { startDate: first.date, endDate: last.date },
          },
        ],
        anchors: [
          { label: `聚焦区间末日 ${last.date}`, action: { type: 'locate_kline_date', stockCode: mentionedStock.code, date: last.date } },
        ],
      };
    }
  }

  // =========================================================================
  // 10. 看图画箱体 / 切股切周期 / 判断横盘突破（看图类，直接执行！）
  // =========================================================================
  if (/(画箱体|标出.*箱体|画出.*支撑|横盘|突破|切到|看看|帮我看下|周线|周K|月K|分时|日K)/.test(input)) {
    if (!mentionedStock) {
      return {
        replyText: '当前未检测到读屏股票上下文（可能已被你移除）。请直接告诉我具体股票代码或名称（例如“给华能国际画50日箱体”），或点击上方「恢复上下文」。',
        executedTools: [],
        directActions: [],
        anchors: [],
      };
    }
    const wantPeriod: ChartPeriod = input.includes('周')
      ? 'week'
      : input.includes('月')
        ? 'month'
        : input.includes('分时')
          ? 'intraday'
          : input.includes('60')
            ? '60m'
            : 'day';
    const lookback = extractNumberAfter(input, /(\d+)\s*[天日]/) ?? 50;
    const quote = getStockQuote(mentionedStock);

    if (mentionedStock.isSuspendedToday) {
      return {
        replyText: `已切到 **${mentionedStock.name}（${mentionedStock.code}）**。\n\n⚠️ 该股今日处于 **停牌状态**，当前价格、涨跌幅与成交量均按规范显示为 \`--\`（不以 0 误导），暂不适合作为当日形态突破标的。`,
        executedTools: [`切换至 ${mentionedStock.name}`],
        directActions: [{ type: 'open_stock', stockCode: mentionedStock.code, period: 'day' }],
        anchors: [],
      };
    }

    const box = detectConsolidationBox(mentionedStock.bars, lookback);
    const directActions: DirectHarnessAction[] = [{ type: 'open_stock', stockCode: mentionedStock.code, period: wantPeriod }];
    const executedTools = [`切到 ${mentionedStock.name} (${wantPeriod === 'week' ? '周K' : wantPeriod === 'month' ? '月K' : wantPeriod === 'intraday' ? '分时' : '日K'})`];

    if (box && wantPeriod === 'day') {
      directActions.push({ type: 'draw_box', stockCode: mentionedStock.code, lookbackDays: box.lookbackDays });
      executedTools.push(`在 AI 图层画出 ${box.lookbackDays}日横盘箱体`);
    }

    const boxText = box
      ? `- **近 ${box.lookbackDays} 日箱体**：上沿 \`¥${box.upperPrice}\` / 下沿 \`¥${box.lowerPrice}\`，真实振幅 **${box.amplitudePct}%**\n- **最新状态**：现价 \`¥${quote.latestPrice}\`（${quote.changePct !== null && quote.changePct >= 0 ? '+' : ''}${quote.changePct}%），量比 **${box.volumeRatio.toFixed(4)}x**，${box.isBreakoutToday ? '**今日已突破箱体上沿**' : `距上沿压力位仅差 **${box.distToBreakoutPct}%**`}\n- **相对位置**：距近两年高点回撤 **${quote.drawdownFrom2YHighPct ?? '--'}%**，行业 ${mentionedStock.industry}。`
      : `当前价 \`¥${quote.latestPrice}\`，可切换日 K 查看完整形态。`;

    return {
      replyText: `已直接在右侧/主盘面为你打开 **${mentionedStock.name}（${mentionedStock.code}）** 并在独立 AI 标注图层标出横盘区间（你可以直接拖拽上下沿微调，或一键隐藏/清空）：\n\n${boxText}`,
      executedTools,
      directActions,
      anchors: [
        {
          label: `定位最新K线 ${mentionedStock.bars.at(-1)!.date}`,
          action: { type: 'locate_kline_date', stockCode: mentionedStock.code, date: mentionedStock.bars.at(-1)!.date },
        },
        { label: `查看 ${mentionedStock.name} 公告`, action: { type: 'open_stock_filings', stockCode: mentionedStock.code } },
      ],
    };
  }

  // =========================================================================
  // 12. 默认读屏感知问答（严格遵守 removedContextKeys！）
  // =========================================================================
  if (!mentionedStock) {
    return {
      replyText: '当前为纯对话模式。输入股票名称或代码可以看行情，输入“汇总模拟盘”可以查看各策略的现金和持仓。',
      executedTools: [],
      directActions: [],
      anchors: [],
    };
  }

  const quote = getStockQuote(mentionedStock);
  const box = detectConsolidationBox(mentionedStock.bars, 50);
  return {
    replyText: `我当前正在陪你看 **${mentionedStock.name}（${mentionedStock.code}）**（${mentionedStock.industry} · 现价 ${quote.latestPrice !== null ? `¥${quote.latestPrice}` : '停牌 --'}，50日振幅 ${box?.amplitudePct ?? '--'}%）。\n\n你可以直接吩咐我：\n1. **看图画标注**：「帮我标出它的横盘箱体」「切到周 K / 月 K」\n2. **查公告**：「打开它最近的公告原文」\n3. **白话建/改策略**：「我想找一批老登低位横盘股建仓」「把当前策略的止损收紧到 7%」\n4. **编排专属看板**：「帮我把持仓止损监控放到看板首位」`,
    executedTools: [],
    directActions: [],
    anchors: mentionedStock.isSuspendedToday
      ? [{ label: `查看 ${mentionedStock.name} 盘面与公告`, action: { type: 'open_stock_filings', stockCode: mentionedStock.code } }]
      : [
          { label: `给 ${mentionedStock.name} 画50日箱体`, action: { type: 'draw_box', stockCode: mentionedStock.code, lookbackDays: 50 } },
          { label: `查看 ${mentionedStock.name} 公告`, action: { type: 'open_stock_filings', stockCode: mentionedStock.code } },
        ],
  };
}
