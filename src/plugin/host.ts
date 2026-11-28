/**
 * 鲸盘（WhaleDesk）DeepSeek Harness 原生 Host 插件入口
 * - 安全路由 /whaledesk-api（校验同源与防跨站，POST /commands/consume 幂等消费，杜绝 GET 副作用）
 * - 9 个 whaledesk_* 原生 DeepSeek 工具
 * - 系统提示词注入严格清洗换行/控制字符并限长，杜绝间接 Prompt Injection，Cordis 卸载自动清理内存态
 */
import { A_SHARES_STOCKS } from '../data/aSharesData';
import { INITIAL_STRATEGIES, LEGACY_EARNINGS_TEMPLATE } from '../data/initialState';
import {
  detectConsolidationBox,
  getStockQuote,
} from '../engine/strategyEngine';
import type {
  ChartPeriod,
  DashboardWidgetId,
  MainOverlay,
  PendingProposal,
  Strategy,
  WorkspaceContextSnapshot,
} from '../types';

import {readValuationFacts,validValuationQuery} from '../data/valuationFacts';
import { markRealLedgers, scanRealLedgers, type SimulationScanRequest } from '../engine/realSimulation';
import { cachedCodes, readCachedStocks, writeFetchedStocks, getDailyCacheStatus, warmDailyCache, marketSessions, needsDailySync } from './dailyCache';
import { screenPool, stockDetails, enrichScan } from './screenPool';
import { shanghaiDay } from '../data/dailyRows';
import { readFrame, marketCode } from '../data/quoteFeed';
import { readFinancialSnapshots, readQualityStockPool } from '../data/financialPool';
import {hithinkQuery, resolveHithinkApiKey} from '../data/hithink';
import {hithinkStatus,checkHithink} from '../data/hithinkStatus';
import {runDailyRequest,type DailyRequest} from '../engine/realDailyRequest';
import {captureHistoricalBacktest,replayDailyBacktest} from '../engine/dailyBacktest';
import {compareCompanyGuidance,readCompanyHistory,readCompanyAnnouncements} from '../data/companyHistory';
import {priceBacktestStrategy} from '../engine/backtestRequest';
import {listStudies,newStudy,readStudy,recentStudies,saveStudyAnswer} from './selectionStudies';
import { resolveCode } from '../data/quoteCatalog';
import { readIndices } from '../data/marketIndices';
import { briefingCategories, briefingEvidenceTypes, type BriefingCollectionInput } from '../data/dailyBriefingTypes';
import { collectBriefingSnapshot, readBriefingSnapshot, readLatestBriefingState, saveBriefingInput, saveBriefingResult } from './dailyBriefing';
import { computeNextScheduledSlot, findDueBriefingSlot, markScheduledDeliveryFailed, readBriefingScheduleState,
  runScheduledBriefingCheck, updateBriefingScheduleConfig } from './briefingScheduler';
let breadthCache: { until: number; data: Record<string, unknown> } | null = null;

async function readCachedHithinkBreadth(): Promise<Record<string, unknown>> {
  if (!resolveHithinkApiKey()) return { source: 'unavailable', reason: 'missing_key' };
  if (breadthCache && breadthCache.until > Date.now()) return breadthCache.data;
  try {
    const data = await hithinkQuery({ kind: 'breadth' }) as Record<string, unknown>;
    breadthCache = { until: Date.now() + 5 * 60_000, data };
    return data;
  } catch (e) {
    return { source: 'unavailable', reason: e instanceof Error ? e.message : 'unavailable' };
  }
}

export const name = 'whaledesk';

const rulePatchHelp = '将用户口语化的换池或增删条件转为 update_strategy_rules 的 patchRules：poolPreset 可选 all_a、quality_a、bluechip、watchlist、custom，自定义代码放在 customPoolCodes。disabledBlocks 为关闭项的完整列表，可选 low、box、price、vol、profit_positive、profit_growth、revenue_growth、roe、dividend_yield、consensus_growth。形态参数为 minDrawdownFrom2YHighPct、boxLookbackDays、maxBoxAmplitudePct、breakoutVolumeRatio。业绩参数为 excludeLoss、minProfitGrowthPct、minRevenueGrowthPct、minRoePct、minDividendYieldPct、minConsensusGrowthPct，数值项设为 null 可移除门槛。';

interface HttpReqLike extends AsyncIterable<Uint8Array | string> {
  url?: string;
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
}

interface HttpResLike {
  once?(event:'close',listener:()=>void):void;
  off?(event:'close',listener:()=>void):void;
  writeHead(statusCode: number, headers?: Record<string, string>): void;
  end(body?: string): void;
}

interface ReportedState {
  updatedAt: string;
  context: WorkspaceContextSnapshot;
  strategies: Strategy[];
  watchlistCodes?: string[];
  positions?: BriefingCollectionInput['positions'];
  enableFees?: boolean;
  ledgersSummary: Record<string, unknown>;
  unreadSignalsCount: number;
}

interface QueuedCommand {
  id: string;
  kind: 'direct_action' | 'proposal' | 'open_panel' | 'briefing_updated' | 'run_scheduled_briefing';
  silent?: boolean;
  directAction?: Record<string, unknown>;
  proposal?: PendingProposal;
  summary?: string;
}

const VALID_PERIODS = new Set<ChartPeriod>(['intraday', 'day', 'week', 'month', '60m']);
const VALID_OVERLAYS = new Set<MainOverlay>(['MA', 'BOLL']);
const VALID_WIDGETS = new Set<DashboardWidgetId>([
  'box_mini_wall',
  'breakout_radar',
  'box_positions',
  'earnings_calendar',
  'surprise_rank',
  'holding_countdown',
]);
const VALID_PROPOSAL_KINDS = new Set<PendingProposal['kind']>([
  'create_watchlist_group',
  'create_strategy',
  'update_strategy_rules',
  'toggle_strategy_status',
]);

let latestReported: ReportedState | null = null;
const pendingCommands: QueuedCommand[] = [];
let cmdSeq = 0;

function enqueueCommand(cmd: Omit<QueuedCommand, 'id'>): QueuedCommand {
  cmdSeq += 1;
  const full: QueuedCommand = { id: `wd-cmd-${Date.now()}-${cmdSeq}`, ...cmd };
  pendingCommands.push(full);
  if (pendingCommands.length > 30) {
    pendingCommands.splice(0, pendingCommands.length - 30);
  }
  return full;
}

/** 清洗并截断进入 systemPrompt 的外部文本，防范间接 Prompt Injection */
function sanitizePromptField(val: unknown, maxLen = 64): string {
  if (typeof val !== 'string') return '';
  return val
    .replace(/[\r\n\t\u0000-\u001f]+/g, ' ')
    .replace(/\{\{|\}\}/g, '')
    .trim()
    .slice(0, maxLen);
}

/** 统一获取按当前页面定制、且已严格剔除 removedContextKeys 的有效屏幕上下文 */
function getEffectiveReportedContext(): {
  activeModule: string;
  stockCode?: string;
  stockName?: string;
  period?: ChartPeriod;
  adjustMode?: string;
  activeTab?: string;
  selectedRange?: WorkspaceContextSnapshot['selectedRange'];
  activeFilingTitle?: string;
  activeStrategyId?: string;
  activeStrategyName?: string;
  strategySubTab?: string;
  includeMarketOverview?: boolean;
  includeDailyBriefing?: boolean;
  activeWatchlistName?: string;
  activeWatchlistStocks?: string[];
  simulationSummary?: WorkspaceContextSnapshot['simulationSummary'];
  includeSimulationPositions?: boolean;
  includeSimulationSignals?: boolean;
} | null {
  if (!latestReported) return null;
  const c = latestReported.context;
  const removed = new Set(c.removedContextKeys ?? []);
  const mod = c.activeModule || 'home';

  if (mod === 'home') {
    return {
      activeModule: mod,
      includeMarketOverview: !removed.has('market_overview'),
      includeDailyBriefing: !removed.has('daily_briefing'),
      activeWatchlistName: removed.has('watchlist') ? undefined : c.activeWatchlistName,
      activeWatchlistStocks: removed.has('watchlist') ? undefined : c.activeWatchlistStocks,
    };
  }
  if (mod === 'market') {
    return {
      activeModule: mod,
      stockCode: removed.has('stock') ? undefined : c.stockCode,
      stockName: removed.has('stock') ? undefined : c.stockName,
      period: c.period,
      adjustMode: c.adjustMode,
      activeTab: c.activeTab,
      selectedRange: removed.has('range') ? undefined : c.selectedRange,
      activeFilingTitle: removed.has('filing') ? undefined : c.activeFilingTitle,
    };
  }
  if (mod === 'strategy') {
    return {
      activeModule: mod,
      activeStrategyId: removed.has('strategy') ? undefined : c.activeStrategyId,
      activeStrategyName: removed.has('strategy') ? undefined : c.activeStrategyName,
      strategySubTab: removed.has('strategy') ? undefined : c.strategySubTab,
    };
  }
  if (mod === 'simulation') {
    return {
      activeModule: mod,
      simulationSummary: c.simulationSummary,
      includeSimulationPositions: !removed.has('simulation_positions'),
      includeSimulationSignals: !removed.has('simulation_signals'),
    };
  }
  return {
    activeModule: mod,
  };
}

/** 校验同源/本机回环请求栅栏，拒绝跨站恶意网页读写 /whaledesk-api */
function isTrustedLocalRequest(req: HttpReqLike): boolean {
  const headers = req.headers ?? {};
  const secFetchSite = String(headers['sec-fetch-site'] ?? '').toLowerCase();
  if (secFetchSite === 'cross-site') return false;

  const host = String(headers['host'] ?? '').toLowerCase();
  const origin = String(headers['origin'] ?? '').toLowerCase();
  if (origin && host) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (originHost !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** 根据代码、全称、无歧义白名单简称或拼音查找 A 股标的 */
function findStock(query: string) {
  const q = query.trim();
  if (!q) return undefined;
  const upper = q.toUpperCase();
  return A_SHARES_STOCKS.find(
    (s) =>
      s.code === q ||
      s.name === q ||
      s.name.includes(q) ||
      s.pinyin === upper ||
      s.aliases?.some((a) => a === q || q.includes(a)),
  );
}

/** 精确按 UTF-8 字节长度解析请求体，防止多字节字符绕过上限 */
async function readJsonBody(req: HttpReqLike, maxBytes = 512 * 1024): Promise<unknown> {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  let totalBytes = 0;
  for await (const chunk of req) {
    const byteLen = typeof chunk === 'string' ? encoder.encode(chunk).byteLength : chunk.byteLength;
    totalBytes += byteLen;
    if (totalBytes > maxBytes) throw new Error('Request body too large');
    text += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  if (!text.trim()) return {};
  return JSON.parse(text);
}

function sendJson(res: HttpResLike, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function makeTool(spec: {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  isConcurrencySafe?: boolean;
  execute: (args: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
}) {
  return {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args: unknown, value: unknown) => [
        { type: 'text', text: JSON.stringify(value, null, 2) },
      ],
    },
    isConcurrencySafe: () => Boolean(spec.isConcurrencySafe),
    async execute(args: unknown) {
      const obj = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
      return await spec.execute(obj);
    },
  };
}

interface DshContextLike {
  inject: (services: string[], callback: (ctx: any) => void) => void;
  effect: (fn: () => (() => void) | void, label?: string) => void;
}

const WHALEDESK_PROMPT_GUIDE = `
## 鲸盘（WhaleDesk）A 股 AI 金融工作台协作能力

当前已安装「鲸盘（WhaleDesk）」原生插件（已嵌入会话顶部「鲸盘」标签页、底部盘面副驾浮卡与对话流内联卡片）。当用户讨论 A 股行情、低位横盘箱体、年报超预期、白话选股策略、回测、模拟盘或要求在盘面画图/查看公告时，请按以下规则协作：
1. 读屏优先复用：优先直接读取系统上下文中的「[鲸盘 WhaleDesk 实时读屏]」了解当前页面、标的、框选区间、自选组、策略或持仓，无需每轮重复调用 whaledesk_get_screen_context；仅当实时读屏缺失，或需要查询完整策略/账本明细时再调用该工具。若用户移除了某项读屏上下文，绝不擅自假定该标的或策略，也不需要多余调用 open_panel。
2. 看图直接做：仅在用户明确需要切页、切股、画箱体、叠加 MA/BOLL、定位公告或编排看板时，再调用 whaledesk_control_view；无需在纯问答时额外调用 open_panel。
3. 严禁演示样本、数据源口径准确：所有策略、选股、回测、估值与行情分析一律只使用真实接口数据（tencent / eastmoney / hithink），不再创建或推荐内置演示样本策略。个股行情以 whaledesk_query_stock 返回的日期和 source 为准；source 为 tencent、eastmoney 或 hithink 时直接标注真实来源与日期，若接口暂不可用导致无真实数据则如实告知缺失、绝不用演示样本冒充。策略页与 whaledesk_screen_and_backtest 共用指定股票的真实日 K 回测，必须说明实际范围与省略的条件。
4. 改数据先确认：凡涉及新建/修改策略规则、启停策略或新建自选分组，必须调用 whaledesk_propose_mutation 推送确认卡片，由用户点击确认后生效，切勿口头宣称已修改。
5. 每日精选：先用 whaledesk_daily_briefing(action="read") 读取指定或最新快照，仅按快照里的事实、交易日、扫描范围和缺失说明研判。选出最值得核对的 1~3 件事，写明依据与风险，按优先级排序；需要保存时用同一 snapshotId 调用 action="save"。若没有可支持的事实，说明原因，勿编造条目。
6. 副驾回复风格与明确交易计划：
   - 面向用户个人自用的决策工作台，回复必须**结论前置、立场鲜明、敢给具体操作建议**，严禁使用“可能涨也可能跌”“不算高也不算低”“不构成投资/买卖建议，请自行决策”等空洞打太极或免责套话。
   - 只要用户在问个股行情、走势、估值或值不值得买，在拿到真实行情/箱体/估值数据后，必须直接给出**可执行的交易计划**：
     · **操作倾向**：明确给出「偏多低吸 / 右侧突破买 / 持有观察 / 逢高减仓 / 观望不追」之一；
     · **具体买点**：基于当前支撑位、箱体下沿或突破位给出明确参考价位区间与量价条件；
     · **具体卖点（止盈/压力位）**：给出明确目标价或分批止盈位；
     · **明确止损位**：给出跌破即失效的具体价格与仓位建议（如轻仓试探/分批）。
   - 篇幅适配底部半高浮卡：分 3~5 条紧凑要点（优先控制在 300~500 字内，用户要求展开时再写长文）；不暴露内部工具名或代码字段名；非策略页不主动兜售后台未挂载的策略。
`.trim();

/** Cordis Host 插件入口 */
export function apply(ctx: DshContextLike): void {
  // 插件卸载/热重载时彻底清理模块级内存态，杜绝脏数据残留
  ctx.effect(
    () => () => {
      latestReported = null;
      pendingCommands.splice(0, pendingCommands.length);
    },
    'whaledesk: state cleanup',
  );

  ctx.effect(() => {
    let checking = false;
    let disposed = false;
    async function check() {
      if (checking || disposed) return;
      checking = true;
      try {
        const result = await runScheduledBriefingCheck({ isActive: () => !disposed });
        if (disposed) return;
        if (result.triggered) {
          const { snapshot, slotKey, slotLabel, prompt } = result;
          enqueueCommand({ kind: 'run_scheduled_briefing', summary: `定时触发：${slotLabel} AI 每日精选`,
            directAction: { type: 'run_scheduled_briefing', snapshotId: snapshot.id, slotKey, slotLabel, prompt } });
        } else if (result.outcome) {
          enqueueCommand({ kind: 'briefing_updated', silent: true });
        }
      } catch (error) {
        if (!disposed) console.warn('鲸盘定时检查失败', error);
      } finally { checking = false; }
    }
    let interval: ReturnType<typeof setInterval> | undefined;
    const startup = setTimeout(() => {
      if (disposed) return;
      interval = setInterval(check, 60_000);
      interval.unref?.();
      return check();
    }, 8_000);
    startup.unref?.();
    return () => { disposed = true; clearTimeout(startup); clearInterval(interval); };
  }, 'whaledesk: briefing scheduler');

  const cacheLife=new AbortController();
  ctx.effect(()=>{
    let checking=false;
    async function check(startup=false) {
      const signal=cacheLife.signal;
      if(checking || signal.aborted) return;
      checking=true;
      try {
        const local=new Date(Date.now()+28800000),today=shanghaiDay(Date.now());
        if(!startup && (local.getUTCDay()%6===0 || local.toISOString().slice(11,16)<'15:10')) return;
        const status=await getDailyCacheStatus();
        if(status.running || (!startup && status.closedDate===today)) return;
        if(!status.cachedCount) {await warmDailyCache({signal});return;}
        const latest=(await marketSessions(signal).catch(()=>[])).at(-1);
        if(!latest && Date.now()-Date.parse(status.lastWarmAt??'1970-01-01')>900000) {await warmDailyCache({signal});return;}
        if(latest && needsDailySync(status,latest))
          await warmDailyCache({signal});
      } catch { /* 下轮重新核对。 */ } finally {checking=false;}
    }
    const startup=setTimeout(()=>void check(true),12000),timer=setInterval(()=>void check(),900000);
    startup.unref?.();timer.unref?.();
    return ()=>{clearTimeout(startup);clearInterval(timer);cacheLife.abort();};
  },'whaledesk: daily cache');
  // 1. 挂载 /whaledesk-api 安全路由
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () =>
        webCtx.webServer.register({
          kind: 'prefix',
          path: '/whaledesk-api',
          handler: async (req: HttpReqLike, res: HttpResLike) => {
            if (!isTrustedLocalRequest(req)) {
              sendJson(res, 403, { ok: false, error: 'forbidden cross-site request' });
              return;
            }
            const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
            const pathname = urlObj.pathname;
            if (pathname==='/whaledesk-api/cache/status' && req.method==='GET' ||
                pathname==='/whaledesk-api/cache/warm' && req.method==='POST' ||
                pathname==='/whaledesk-api/pool/screen-box' && req.method==='POST' ||
                pathname==='/whaledesk-api/fundamentals' && req.method==='GET') {
              const request=new AbortController();
              const disconnect=()=>request.abort();
              res.once?.('close',disconnect);
              const signal=AbortSignal.any([cacheLife.signal,request.signal]);
              try {
                if(pathname.endsWith('/warm')) {
                  const body=(await readJsonBody(req,65536)??{}) as {forceFull?:boolean;codes?:string[]};
                  if(body.forceFull!==undefined && typeof body.forceFull!=='boolean' ||
                    body.codes!==undefined && (!Array.isArray(body.codes)||body.codes.some(c=>typeof c!=='string'||!marketCode(c)))) throw Error('无效的缓存同步参数');
                  void warmDailyCache({...body,signal:cacheLife.signal}).catch(()=>{});
                }
                if(pathname.endsWith('/screen-box')) {
                  const body=await readJsonBody(req) as Pick<SimulationScanRequest,'watchlists'> & {strategy:Strategy};
                  sendJson(res,200,await screenPool(body.strategy,body.watchlists??[],signal,cacheLife.signal));
                } else if(pathname.endsWith('/fundamentals')) {
                  sendJson(res,200,await stockDetails(urlObj.searchParams.get('code')??'',signal));
                } else sendJson(res,200,await getDailyCacheStatus());
              } catch(e) {if(!signal.aborted) sendJson(res,400,{error:(e as Error).message});}
              finally {res.off?.('close',disconnect);}
              return;
            }
            if (req.method === 'POST' && (pathname === '/whaledesk-api/simulation/scan' || pathname === '/whaledesk-api/simulation/mark')) {
              try {
                const body = await readJsonBody(req, 8 * 1024 * 1024) as SimulationScanRequest;
                if (!body?.ledgers || typeof body.ledgers !== 'object' || Array.isArray(body.ledgers)) throw Error('缺少模拟账本');
                const result = pathname.endsWith('/scan') ? await scanRealLedgers(body,readFrame,{signal:cacheLife.signal,allCodes:cachedCodes,readStocks:readCachedStocks,writeStocks:stocks=>writeFetchedStocks(stocks,cacheLife.signal),enrich:(stocks,strategies,pools)=>enrichScan(stocks,strategies,pools,cacheLife.signal)}) : await markRealLedgers(body.ledgers, readFrame);
                sendJson(res, 200, result);
              } catch (e) { sendJson(res, 400, { ok: false, error: (e as Error).message }); }
              return;
            }
            if (pathname === '/whaledesk-api/briefing' && req.method === 'GET') {
              try { sendJson(res, 200, await readLatestBriefingState(new Date())); }
              catch { sendJson(res, 503, { ok: false, error: '无法读取每日精选' }); }
              return;
            }
            if (pathname === '/whaledesk-api/briefing/schedule' && (req.method === 'GET' || req.method === 'POST')) {
              try {
                const schedule = req.method === 'POST' ? await updateBriefingScheduleConfig(await readJsonBody(req, 4096))
                  : await readBriefingScheduleState();
                sendJson(res, 200, { ok: true, schedule, nextRun: computeNextScheduledSlot(new Date(), schedule.config) });
              } catch (error) { sendJson(res, 400, { ok: false, error: (error as Error).message }); }
              return;
            }
            if (pathname === '/whaledesk-api/briefing/schedule/delivery-error' && req.method === 'POST') {
              try {
                const body = await readJsonBody(req, 4096) as { snapshotId?: string };
                if (typeof body?.snapshotId !== 'string') throw Error('缺少快照 ID');
                await markScheduledDeliveryFailed(body.snapshotId);
                enqueueCommand({ kind: 'briefing_updated', silent: true });
                sendJson(res, 200, { ok: true });
              } catch (error) { sendJson(res, 400, { ok: false, error: (error as Error).message }); }
              return;
            }
            if (pathname === '/whaledesk-api/briefing/collect' && req.method === 'POST') {
              try {
                const input = await readJsonBody(req) as BriefingCollectionInput;
                const snapshot = await collectBriefingSnapshot(input);
                sendJson(res, 200, { ok: true, snapshot });
              } catch (e) { sendJson(res, 400, { ok: false, error: (e as Error).message }); }
              return;
            }
            if (pathname === '/whaledesk-api/financials' && req.method === 'GET') {
              const codes = urlObj.searchParams.getAll('codes').flatMap(value => value.split(/[\s,，、]+/));
              try { sendJson(res, 200, await readFinancialSnapshots(codes)); }
              catch (e) { sendJson(res, 503, { error: (e as Error).message }); }
              return;
            }
            if (pathname === '/whaledesk-api/pool/quality' && req.method === 'GET') {
              const params = urlObj.searchParams;
              const options: NonNullable<Parameters<typeof readQualityStockPool>[0]> = {};
              const excludeLoss = params.get('excludeLoss');
              if (excludeLoss !== null && excludeLoss !== 'true' && excludeLoss !== 'false') {
                sendJson(res, 400, { error: 'excludeLoss 仅接受 true 或 false' });
                return;
              }
              options.excludeLoss = excludeLoss !== 'false';
              for (const [param, field] of [['limit', 'limit'], ['minProfitGrowth', 'minProfitGrowthPct'],
                ['minRevenueGrowth', 'minRevenueGrowthPct'], ['minRoe', 'minRoePct']] as const) {
                const raw = params.get(param);
                if (raw === null) continue;
                const value = Number(raw);
                if (!raw.trim() || !Number.isFinite(value)) {
                  sendJson(res, 400, { error: param + ' 必须是有限数值' });
                  return;
                }
                options[field] = value;
              }
              try { sendJson(res, 200, await readQualityStockPool(options)); }
              catch (e) { sendJson(res, 503, { error: (e as Error).message }); }
              return;
            }
            if(pathname==='/whaledesk-api/sources/hithink' && (req.method==='GET'||req.method==='POST')){
              sendJson(res,200,req.method==='GET'?hithinkStatus():await checkHithink());return;
            }
            if(pathname==='/whaledesk-api/breadth' && req.method==='GET'){
              sendJson(res,200,await readCachedHithinkBreadth());return;
            }
            if(pathname==='/whaledesk-api/valuation' && req.method==='GET'){
              const code=urlObj.searchParams.get('code')??'',day=urlObj.searchParams.get('date')??undefined;
              if(!validValuationQuery(code,day)){sendJson(res,400,{error:'证券或日期无效'});return;}
              try{sendJson(res,200,await readValuationFacts(code,day));}catch{sendJson(res,503,{error:'东方财富估值暂不可用'});}return;
            }
            if(pathname==='/whaledesk-api/company-announcements' && req.method==='GET'){
              const category=urlObj.searchParams.get('kind')??'recent';
              if(category!=='recent'&&category!=='annual'){sendJson(res,400,{error:'未知公告类别'});return;}
              try{sendJson(res,200,await readCompanyAnnouncements(urlObj.searchParams.get('code')??'',category));}
              catch(e){sendJson(res,503,{error:(e as Error).message});}return;
            }
            if(pathname==='/whaledesk-api/company-history' && req.method==='GET'){
              try{
                const history=await readCompanyHistory(urlObj.searchParams.get('code')??'');
                sendJson(res,200,{...history,comparisons:compareCompanyGuidance(history),historicalStFilterAvailable:false});
              }catch(e){sendJson(res,503,{error:(e as Error).message});}return;
            }
            if(pathname==='/whaledesk-api/backtests/history' && req.method==='POST'){
              try{
                const body=(await readJsonBody(req,8192)) as {codes?:unknown;rangeKey?:unknown;mode?:unknown;strategy?:unknown;enableFees?:boolean;minAboveUpperPct?:unknown;excludeLoss?:unknown};
                const range=body?.rangeKey??'1y',mode=body?.mode;
                if(!Array.isArray(body?.codes)||body.codes.some(c=>typeof c!=='string')||(range!=='6m'&&range!=='1y'&&range!=='all'))throw Error('请输入标的和有效回测区间');
                if(mode!=='annual-guidance'&&mode!=='annual-profit-filter')throw Error('请选择公司预告上限或历史年报盈亏筛选');
                const template = mode === 'annual-guidance'
                  ? LEGACY_EARNINGS_TEMPLATE
                  : (INITIAL_STRATEGIES.find(s => s.kind === 'box_breakout') ?? INITIAL_STRATEGIES[0]);
                const defaultStrategy={...template,id:mode==='annual-guidance'?'annual-company-guidance-v1':'annual-profit-price-v1',
                  rules:{...template.rules,excludeST:false,industries:[],excludeLoss:mode==='annual-profit-filter'||body.excludeLoss===true}};
                let strategy=defaultStrategy;
                if(mode==='annual-profit-filter'&&body.strategy!==undefined){
                  const submitted=body.strategy as Strategy;
                  if(submitted?.rules?.excludeST||submitted?.rules?.industries?.length)throw Error('历史 ST、行业归属还没有完整覆盖');
                  strategy=priceBacktestStrategy(submitted,true,template).strategy;
                  strategy={...strategy,rules:{...strategy.rules,excludeLoss:true}};
                }
                const threshold=body.minAboveUpperPct??0;
                if(typeof threshold!=='number'||!Number.isFinite(threshold)||threshold<0||threshold>100)throw Error('超出预告上限的比例须在 0–100%');
                const snapshot=await captureHistoricalBacktest(body.codes);
                const reply=replayDailyBacktest(snapshot,strategy,{rangeKey:range,enableFees:body.enableFees!==false,...(mode==='annual-guidance'?{guidanceAboveUpperPct:threshold}:{})});
                sendJson(res,200,{...reply,mode,...(mode==='annual-guidance'?{guidanceAboveUpperPct:threshold}:{})});
              }catch(e){sendJson(res,400,{error:(e as Error).message});}return;
            }
            if(pathname==='/whaledesk-api/backtests/daily' && req.method==='POST'){
              try{
                sendJson(res,200,await runDailyRequest((await readJsonBody(req,8192)) as DailyRequest));
              }catch(e){sendJson(res,400,{error:(e as Error).message});}return;
            }
            if(pathname==='/whaledesk-api/studies/recent' && req.method==='GET'){
              try{sendJson(res,200,await recentStudies());}
              catch{sendJson(res,503,{error:'暂时无法读取研究记录'});}return;
            }
            if(pathname==='/whaledesk-api/studies' && (req.method==='POST'||req.method==='GET')){
              try{const data=req.method==='POST'?await newStudy(await readJsonBody(req)):await listStudies(urlObj.searchParams.get('code')||'',urlObj.searchParams.get('adj')||'qfq');sendJson(res,200,data);}
              catch(e){sendJson(res,400,{error:(e as Error).message});}return;
            }
            if(pathname === '/whaledesk-api/indices' && req.method === 'GET'){sendJson(res,200,await readIndices());return;}
            if (pathname === '/whaledesk-api/quote' && req.method === 'GET') {
              try {
                const code = await resolveCode(urlObj.searchParams.get('q') ?? '');
                if (!code) { sendJson(res,404,{found:false}); return; }
                const part = urlObj.searchParams.get('period');
                const frame = await readFrame(code,urlObj.searchParams.get('adj')==='none'?'none':'qfq',part==='intraday'||part==='60m'?part:'day');
                sendJson(res,200,frame);
              } catch { sendJson(res,503,{found:false}); }
              return;
            }

            if (pathname === '/whaledesk-api/health' && req.method === 'GET') {
              sendJson(res, 200, {
                ok: true,
                plugin: '@local/dsh-whaledesk',
                quoteDateSource: '查询具体证券以取得数据日',
                hasScreenContext: latestReported !== null,
              });
              return;
            }

            if (pathname === '/whaledesk-api/context' && req.method === 'POST') {
              try {
                const body = (await readJsonBody(req)) as Partial<ReportedState> & { briefingInput?: unknown };
                if (body?.briefingInput !== undefined) await saveBriefingInput(body.briefingInput);
                if (body && body.context) {
                  latestReported = {
                    updatedAt: new Date().toISOString(),
                    context: body.context,
                    watchlistCodes: body.watchlistCodes,
                    positions: body.positions,
                    enableFees: typeof body.enableFees==='boolean'?body.enableFees:undefined,
                    strategies: Array.isArray(body.strategies) ? body.strategies : [],
                    ledgersSummary: body.ledgersSummary ?? {},
                    unreadSignalsCount: Number(body.unreadSignalsCount ?? 0),
                  };
                }
                sendJson(res, 200, { ok: true });
              } catch {
                sendJson(res, 400, { ok: false, error: 'invalid json' });
              }
              return;
            }

            // 严格使用 POST /commands/consume 消费队列，遵循 HTTP 幂等语义
            if (pathname === '/whaledesk-api/commands/consume' && req.method === 'POST') {
              const batch = pendingCommands.splice(0, pendingCommands.length);
              if (!batch.some(cmd => cmd.kind === 'run_scheduled_briefing')) {
                sendJson(res, 200, { commands: batch });
                return;
              }
              // 客户端可能跨档位、跨日才重连，或排队期间用户已经关闭定时。
              try {
                const state = await readBriefingScheduleState();
                const due = findDueBriefingSlot(new Date(), { ...state, lastAttemptSlotKey: null, lastCompletedSlotKey: null });
                const commands = batch.filter(cmd => cmd.kind !== 'run_scheduled_briefing' ||
                  (state.lastOutcome === 'dispatched' && cmd.directAction?.slotKey === due?.slotKey &&
                   cmd.directAction?.snapshotId === state.lastDispatchedSnapshotId));
                if (state.lastDispatchedSnapshotId && batch.some(cmd => cmd.directAction?.snapshotId === state.lastDispatchedSnapshotId &&
                    cmd.kind === 'run_scheduled_briefing' && !commands.includes(cmd))) {
                  await markScheduledDeliveryFailed(state.lastDispatchedSnapshotId, '该档位已关闭或已过期，已取消等待中的定时精选。');
                }
                sendJson(res, 200, { commands });
              } catch {
                pendingCommands.unshift(...batch);
                sendJson(res, 503, { error: '暂时无法核对定时状态' });
              }
              return;
            }

            sendJson(res, 404, { ok: false, error: 'not found' });
          },
        }),
      'whaledesk: api routes',
    );
  });

  // 2. 注册原生 DeepSeek 工具
  ctx.inject(['tools'], (toolsCtx) => {
    const disposers: (() => void)[] = [];
    disposers.push(toolsCtx.tools.register(makeTool({
      name: 'whaledesk_daily_briefing',
      description: '读取鲸盘实时采集的四大真实盘面素材（腾讯自选股行情异动、策略真实日K突破/蓄势、巨潮最新公告、模拟盘持仓预警），或在研判完成后把精选出的今日最值得关注的 1~3 件事保存落盘并回显至鲸盘首页。严禁编造行情数字或公告链接。',
      parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
        action: { type: 'string', enum: ['read', 'save'], description: '先读取真实素材，研判后再保存' },
        snapshotId: { type: 'string', description: 'read 可指定历史快照，save 必须填写已读取的 UUID' },
        summary: { type: 'string', description: '可选的本次研判摘要' },
        items: { type: 'array', minItems: 1, maxItems: 3, description: 'save 必填，按关注优先级从高到低排列',
          items: { type: 'object', additionalProperties: false, required: ['category', 'evidenceType', 'title', 'reason', 'urgent'],
            properties: {
              priority: { type: 'integer', minimum: 1, maximum: 3, description: '按数组顺序自动编号' },
              category: { type: 'string', enum: briefingCategories, description: '事件分类' },
              urgent: { type: 'boolean', description: '是否需要强提醒' },
              title: { type: 'string', minLength: 4, maxLength: 60, description: '简明事件标题' },
              reason: { type: 'string', minLength: 10, maxLength: 240, description: '列出支持判断的快照事实' },
              evidenceType: { type: 'string', enum: briefingEvidenceTypes, description: '核对入口：个股、策略、公告或模拟持仓' },
              stockCode: { type: 'string', pattern: '^\\d{6}$', description: '对应素材的六位证券代码' },
              stockName: { type: 'string', description: '对应证券名称' },
              strategyId: { type: 'string', description: '对应策略的原始 ID' },
              strategyName: { type: 'string', description: '对应策略名称' },
              filingUrl: { type: 'string', description: '原样复制对应公告的巨潮原文 URL' },
              filingTitle: { type: 'string', description: '对应公告的原始标题' },
            } },
        },
      } },
      execute: async args => {
        try {
          if (args.action === 'read') {
            let snapshot = await readBriefingSnapshot(args.snapshotId as string | undefined);
            if (args.snapshotId === undefined && (!snapshot || Date.now() - Date.parse(snapshot.collectedAt) > 30 * 60_000)) {
              if (!latestReported) throw Error('请先打开鲸盘上报自选股、策略和模拟盘持仓');
              snapshot = await collectBriefingSnapshot(latestReported);
            }
            if (!snapshot) throw Error('未找到对应的真实盘面素材快照');
            return { ok: true, snapshot };
          }
          if (args.action !== 'save') throw Error('action 必须为 read 或 save');
          const briefing = await saveBriefingResult({ snapshotId: args.snapshotId as string,
            summary: args.summary as string | undefined, items: args.items as unknown[] });
          const schedule = await readBriefingScheduleState();
          enqueueCommand({ kind: 'briefing_updated', summary: '已更新今日 AI 精选',
            silent: schedule.lastDispatchedSnapshotId === briefing.snapshotId });
          return { ok: true, briefing, message: '已落盘并同步至鲸盘首页「AI 筛选 · 今日最关心的 3 件事」' };
        } catch (e) { return { ok: false, error: (e as Error).message }; }
      },
    })));
    disposers.push(toolsCtx.tools.register(makeTool({name:'whaledesk_chart_research',description:'读取用户指定的图表选区事实，或把你已写好的中文逐项策略解释保存回该选区，用于图上展示和重开找回。',parameters:{type:'object',properties:{id:{type:'string'},action:{type:'string',enum:['read','save']},answer:{type:'string'}},required:['id','action'],additionalProperties:false},execute:async a=>a.action==='save'?saveStudyAnswer(String(a.id),String(a.answer??'')):{...await readStudy(String(a.id))}})));

    disposers.push(
      toolsCtx.tools.register(
        makeTool({
          name: 'whaledesk_get_screen_context',
          description:
            '读取鲸盘（WhaleDesk）工作台当前屏幕上下文（严格尊重用户移出的读屏胶囊），包括正在看的 A 股标的、K 线周期、框选区间、当前公告、活跃策略与模拟盘摘要。',
          parameters: { type: 'object', properties: {}, additionalProperties: true },
          isConcurrencySafe: true,
          execute: () => {
            const eff = getEffectiveReportedContext();
            if (!latestReported || !eff) {
              return {
                connected: false,
                quoteDateSource: '查询具体证券以取得数据日',
                hint: '鲸盘工作台尚未上报屏幕状态，可调用 whaledesk_control_view 自动打开工作台，或提醒用户点击左侧边栏底部「鲸盘 · AI金融」。',
                availableStrategies: INITIAL_STRATEGIES.map((s) => ({
                  id: s.id,
                  name: s.name,
                  kind: s.kind,
                  status: s.status,
                })),
              };
            }
            return {
              connected: true,
              updatedAt: latestReported.updatedAt,
              quoteDateSource: '查询具体证券以取得数据日',
              activeModule: eff.activeModule,
              home: eff.activeModule === 'home'
                ? {
                    marketOverview: Boolean(eff.includeMarketOverview),
                    dailyBriefing: Boolean(eff.includeDailyBriefing),
                    watchlist: eff.activeWatchlistName
                      ? { name: eff.activeWatchlistName, stocks: eff.activeWatchlistStocks ?? [] }
                      : null,
                  }
                : null,
              stock: eff.stockCode
                ? {
                    code: eff.stockCode,
                    name: eff.stockName,
                    period: eff.period,
                    adjustMode: eff.adjustMode,
                    activeTab: eff.activeTab,
                  }
                : null,
              selectedRange: eff.selectedRange ?? null,
              activeFiling: eff.activeFilingTitle ?? null,
              activeStrategy: eff.activeStrategyId
                ? { id: eff.activeStrategyId, name: eff.activeStrategyName, subTab: eff.strategySubTab }
                : null,
              simulation: eff.activeModule === 'simulation'
                ? {
                    positions: eff.includeSimulationPositions ? eff.simulationSummary?.positionNames ?? [] : [],
                    totalPositions: eff.includeSimulationPositions ? eff.simulationSummary?.totalPositions ?? 0 : 0,
                    unreadSignals: eff.includeSimulationSignals ? eff.simulationSummary?.unreadSignals ?? 0 : 0,
                  }
                : null,
              strategies: latestReported.strategies.filter(s => s.id === eff.activeStrategyId).map((s) => ({
                id: s.id,
                name: s.name,
                kind: s.kind,
                status: s.status,
                version: s.version,
              })),
              ledgersSummary: eff.includeSimulationPositions ? latestReported.ledgersSummary : undefined,
              unreadSignalsCount: eff.includeSimulationSignals ? latestReported.unreadSignalsCount : undefined,
            };
          },
        }),
      ),
    );

    disposers.push(
      toolsCtx.tools.register(
        makeTool({
          name:'whaledesk_hithink',
          description:'同花顺官方补充数据。snapshot 取最新个股行情；daily 取指定证券和日期区间的未复权日 K（量为股）；calendar 取区间内全市场交易日，结合 daily 检查个股缺日，不推定缺日原因；breadth 取最近一个可用交易日的涨停、炸板和封板率（比例）。查历史不要用最新快照或最新市场统计替代。',
          parameters:{type:'object',properties:{kind:{type:'string',enum:['snapshot','daily','calendar','breadth']},code:{type:'string',description:'snapshot、daily 必填六位股票代码'},start:{type:'string',description:'daily、calendar 必填 YYYY-MM-DD'},end:{type:'string',description:'区间终日（含），最多 93 个自然日'}},required:['kind'],additionalProperties:false},
          isConcurrencySafe:true,execute:async(args)=>{try{return await hithinkQuery(args);}catch(e){return {source:'hithink',error:(e as Error).message};}},
        }),
      ),
    );
    disposers.push(
      toolsCtx.tools.register(
        makeTool({
          name:'whaledesk_valuation',
          description:'按证券和可选的精确日期查询东方财富估值、行业板块、总市值（元）及腾讯未复权收盘核对。无记录不回退；估值记录不等于实际成交或历史行业成分，不用于补 K 线。',
          parameters:{type:'object',properties:{code:{type:'string',description:'六位 A 股代码'},date:{type:'string',description:'YYYY-MM-DD，不填取来源最近记录'}},required:['code'],additionalProperties:false},
          isConcurrencySafe:true,
          execute:async args=>{
            const code=String(args.code??''),day=args.date===undefined?undefined:String(args.date);
            if(!validValuationQuery(code,day))return {error:'证券或日期无效'};
            try{return await readValuationFacts(code,day);}catch{return {error:'东方财富估值暂不可用',code};}
          },
        }),
      ),
    );
    disposers.push(
      toolsCtx.tools.register(
        makeTool({
          name: 'whaledesk_query_stock',
          description:
            '查询鲸盘内置 A 股标的的精确行情、估值、横盘箱体形态检测（默认 50 日）与公司公告核心段落。支持传入股票代码、名称或无歧义简称。',
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', description: '股票代码、全称或简称，如 600011、华能国际、福耀' },
              includeAnnouncements: {type:'boolean',description:'查询巨潮最新公告原文链接'},
              boxLookbackDays: { type: 'number', description: '箱体回看交易日数（5~180），默认 50' },
            },
            required: ['query'],
            additionalProperties: true,
          },
          isConcurrencySafe: true,
          execute: async (args) => {
            const query=String(args.query??'');
            const code=await resolveCode(query)??findStock(query)?.code;
            if(!code) return {found:false,message:'未找到证券，请输入六位代码'};
            try {
              const [frame,facts]=await Promise.all([readFrame(code).catch(()=>null),stockDetails(code,cacheLife.signal)]);
              if(!frame) return {found:!!(facts.report||facts.industry||facts.ratingOrgNum!=null||facts.dividendYieldPct!=null),code,name:facts.report?.name??code,quote:null,industry:facts.industry,concepts:facts.concepts,fundamentals:facts,message:'个股行情暂不可用'};
              const stock=frame.stock, quote=getStockQuote(stock); quote.amount=frame.amount;
              return {found:true,code,name:stock.name,industry:facts.industry,concepts:facts.concepts,board:stock.board,isSuspendedToday:stock.isSuspendedToday,
                latestTradeDate:frame.date,source:frame.source,cached:Boolean(frame.cached),quote,box:stock.isSuspendedToday?null:detectConsolidationBox(stock.bars,typeof args.boxLookbackDays==='number'?args.boxLookbackDays:50),
                fundamentals:{peTtm:stock.peTtm,pb:stock.pb,...facts},...(args.includeAnnouncements===true?await readCompanyAnnouncements(code).then(x=>({latestFiling:x.items[0]??null,filingSource:x.source})).catch(()=>({latestFiling:null,filingError:'巨潮暂不可用'})):{})};
            } catch { return {found:false,code,message:'暂未取得该股行情'}; }
          },
        }),
      ),
    );

    disposers.push(
      toolsCtx.tools.register(
        makeTool({
          name: 'whaledesk_control_view',
          description:
            '直接遥控鲸盘工作台界面（只读看图类操作，立即生效无需确认）：自动打开工作台、切股、切周期、叠加 MA/BOLL 指标、在独立 AI 图层画横盘箱体、打开巨潮公告原文、切策略工坊或重排专属看板。',
          parameters: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: [
                  'open_panel',
                  'open_stock',
                  'draw_box',
                  'locate_filing',
                  'open_strategy',
                  'switch_module',
                  'arrange_dashboard',
                ],
                description: '要执行的只读盘面动作',
              },
              stockQuery: { type: 'string', description: '股票代码或名称（切股/画箱体/查看公告时传）' },
              period: { type: 'string', enum: ['intraday', 'day', 'week', 'month', '60m'] },
              overlays: {
                type: 'array',
                items: { type: 'string', enum: ['MA', 'BOLL'] },
                description: '可选：切换主图叠加指标（如 ["MA"] 或 ["MA", "BOLL"]）',
              },
              lookbackDays: { type: 'number', description: '横盘箱体回看天数（5~180），默认 50' },
              strategyId: { type: 'string', description: '策略 ID，如 strat-laodeng / strat-earnings' },
              subTab: { type: 'string', enum: ['dashboard', 'card', 'screen', 'backtest'] },
              module: { type: 'string', enum: ['home', 'market', 'strategy', 'simulation', 'settings'] },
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
                description: 'arrange_dashboard 时指定合法的看板模块顺序',
              },
            },
            required: ['action'],
            additionalProperties: true,
          },
          isConcurrencySafe: false,
          execute: async (args) => {
            const action = String(args.action ?? 'open_panel');
            const eff = getEffectiveReportedContext();
            const strategyPool = latestReported?.strategies.length ? latestReported.strategies : INITIAL_STRATEGIES;

            enqueueCommand({ kind: 'open_panel', summary: '打开鲸盘工作台' });

            if (action === 'open_panel') {
              return { ok: true, executed: '已打开鲸盘 WhaleDesk 工作台' };
            }

            if (action === 'switch_module') {
              const mod = String(args.module ?? 'home');
              if (!['home', 'market', 'strategy', 'simulation', 'settings'].includes(mod)) {
                return { ok: false, error: `无效模块名：${mod}` };
              }
              enqueueCommand({
                kind: 'direct_action',
                directAction: { type: 'switch_module', module: mod },
                summary: `切换到 ${mod} 模块`,
              });
              return { ok: true, executed: `已切换鲸盘至模块 ${mod}` };
            }

            if (action === 'open_stock' || action === 'draw_box' || action === 'locate_filing') {
              const query=String(args.stockQuery??eff?.stockCode??'');
              const code=await resolveCode(query)??findStock(query)?.code;
              if(action==='locate_filing'){
                if(!code)return {ok:false,error:'请指定证券代码'};
                try{const notice=(await readCompanyAnnouncements(code)).items[0];
                 if(!notice)return {ok:false,error:'未找到该证券公告'};
                 enqueueCommand({kind:'direct_action',directAction:{type:'locate_filing',stockCode:code,filingId:notice.id,paragraphId:'original'},summary:'打开巨潮公告'});
                 return {ok:true,executed:'已请求打开个股公告；原文见 PDF。',notice};
                }catch{return {ok:false,error:'巨潮公告未能读取'};}
              }
              const stock = code && action === 'open_stock' ? { code, name: findStock(code)?.name ?? code, isSuspendedToday: false } :
                code ? (await readFrame(code).catch(() => null))?.stock : undefined;
              if (!stock) {
                return {
                  ok: false,
                  error: code ? `暂未取得 ${code} 的真实行情` : args.stockQuery
                    ? `未找到标的：${String(args.stockQuery)}`
                    : '用户未挂载当前股票读屏上下文，请显式传入 stockQuery（股票代码或名称）。',
                };
              }

              const periodVal =
                typeof args.period === 'string' && VALID_PERIODS.has(args.period as ChartPeriod)
                  ? (args.period as ChartPeriod)
                  : 'day';
              const overlaysVal = Array.isArray(args.overlays)
                ? (args.overlays.filter((x) => VALID_OVERLAYS.has(x as MainOverlay)) as MainOverlay[])
                : undefined;

              if (action === 'open_stock') {
                enqueueCommand({
                  kind: 'direct_action',
                  directAction: {
                    type: 'open_stock',
                    stockCode: stock.code,
                    period: periodVal,
                    ...(overlaysVal ? { overlays: overlaysVal } : {}),
                  },
                  summary: `打开 ${stock.name}(${stock.code}) ${periodVal}`,
                });
                return { ok: true, executed: `已切到 ${stock.name}(${stock.code}) ${periodVal}` };
              }

              if (action === 'draw_box' && 'bars' in stock) {
                if (stock.isSuspendedToday) {
                  enqueueCommand({
                    kind: 'direct_action',
                    directAction: { type: 'open_stock', stockCode: stock.code, period: 'day' },
                    summary: `切到停牌股 ${stock.name}`,
                  });
                  return {
                    ok: false,
                    error: `${stock.name}(${stock.code}) 今日停牌，按风控规范不绘制当日箱体突破标注。`,
                  };
                }
                const days = typeof args.lookbackDays === 'number' ? Math.max(5, Math.min(180, Math.round(args.lookbackDays))) : 50;
                enqueueCommand({
                  kind: 'direct_action',
                  directAction: { type: 'open_stock', stockCode: stock.code, period: 'day' },
                  summary: `打开 ${stock.name} 日K`,
                });
                enqueueCommand({
                  kind: 'direct_action',
                  directAction: { type: 'draw_box', stockCode: stock.code, lookbackDays: days },
                  summary: `在 ${stock.name} AI 图层绘制 ${days} 日横盘箱体`,
                });
                const box = detectConsolidationBox(stock.bars, days);
                return {
                  ok: true,
                  executed: `已在 ${stock.name}(${stock.code}) 独立 AI 图层画出 ${days} 日横盘箱体`,
                  box,
                };
              }

              return {ok:false,error:'未知操作'};
            }

            if (action === 'open_strategy') {
              const sid = args.strategyId ? String(args.strategyId) : eff?.activeStrategyId;
              const target = sid ? strategyPool.find((s) => s.id === sid) : undefined;
              if (!target) {
                return {
                  ok: false,
                  error: '未找到目标策略，请指定有效的 strategyId（如 strat-laodeng / strat-earnings）。',
                };
              }
              const subTab = ['dashboard', 'card', 'screen', 'backtest'].includes(String(args.subTab))
                ? String(args.subTab)
                : 'dashboard';
              enqueueCommand({
                kind: 'direct_action',
                directAction: { type: 'open_strategy', strategyId: target.id, subTab },
                summary: `打开策略「${target.name}」(${subTab})`,
              });
              return { ok: true, executed: `已打开策略「${target.name}」的 ${subTab} 视图` };
            }

            if (action === 'arrange_dashboard') {
              const sid = args.strategyId ? String(args.strategyId) : eff?.activeStrategyId;
              const target = sid ? strategyPool.find((s) => s.id === sid) : undefined;
              if (!target) {
                return { ok: false, error: '未找到目标策略，无法编排专属看板。' };
              }
              const validWidgets = Array.isArray(args.widgets)
                ? (args.widgets.filter((w) => VALID_WIDGETS.has(w as DashboardWidgetId)) as DashboardWidgetId[])
                : [];
              if (validWidgets.length === 0) {
                return { ok: false, error: '请传入至少一个合法的 DashboardWidgetId。' };
              }
              enqueueCommand({
                kind: 'direct_action',
                directAction: {
                  type: 'arrange_dashboard',
                  strategyId: target.id,
                  widgets: validWidgets,
                  label: target.name,
                },
                summary: `重新编排「${target.name}」专属动态看板`,
              });
              return { ok: true, executed: `已重新编排「${target.name}」专属动态看板` };
            }

            return { ok: false, error: `未知动作：${action}` };
          },
        }),
      ),
    );

    disposers.push(
      toolsCtx.tools.register(
        makeTool({
          name: 'whaledesk_screen_and_backtest',
          description:
            '用策略页同一引擎回测指定股票的真实日 K，不是全市场选股。规则含未支持的历史条件时，须经用户同意仅跑价格规则。',
          parameters: {
            type: 'object',
            properties: {
              strategyId: {
                type: 'string',
                description: '策略 ID（如 strat-laodeng 或 strat-earnings），缺省时读取当前活跃策略',
              },
              codes: {type:'array',items:{type:'string'},description:'1–12 只六位 A 股代码；省略时使用当前股票'},
              allowPriceOnly:{type:'boolean',description:'仅在用户明确同意省略历史行业、ST 或盈亏条件时为 true'},
              enableFees:{type:'boolean',description:'默认沿用工作台费用设置'},
              rangeKey: {
                type: 'string',
                enum: ['6m', '1y', 'all'],
                description: '回测区间：6m(近半年) / 1y(近1年) / all(全量历史)',
              },
            },
            additionalProperties: true,
          },
          isConcurrencySafe: true,
          execute: async (args) => {
            const eff = getEffectiveReportedContext();
            const sid = args.strategyId ? String(args.strategyId) : eff?.activeStrategyId;
            const pool = latestReported?.strategies.length ? latestReported.strategies : INITIAL_STRATEGIES;
            const found = sid ? pool.find((s) => s.id === sid) : undefined;
            if (!found) {
              return {
                ok: false,
                error: sid
                  ? `未找到策略 ID「${sid}」，请核对可用策略列表。`
                  : '当前未选中策略且未传入 strategyId，请明确指定要回测的策略 ID。',
                availableStrategies: pool.map((s) => ({ id: s.id, name: s.name })),
              };
            }
            try{
              const codes=args.codes??(eff?.stockCode?[eff.stockCode]:[]);
              const {result:bt,coverage,data}=await runDailyRequest({codes,strategy:found,rangeKey:args.rangeKey,allowPriceOnly:args.allowPriceOnly===true,enableFees:typeof args.enableFees==='boolean'?args.enableFees:latestReported?.enableFees});
              const {rangeKey,rangeLabel,startDate,endDate,totalTrades,openPositionsCount,winRatePct,avgReturnPct,cumulativeReturnPct,benchmarkReturnPct,excessReturnPct,maxDrawdownPct,bestTrades,worstTrades,marketData}=bt;
              return {ok:true,source:data.provider,data,coverage,strategy:{id:found.id,name:found.name,version:found.version,kind:found.kind},
                backtest:{rangeKey,rangeLabel,startDate,endDate,totalTrades,openPositionsCount,winRatePct,avgReturnPct,cumulativeReturnPct,benchmarkReturnPct,excessReturnPct,maxDrawdownPct,bestTrades,worstTrades,marketData}};
            }catch(e){return {ok:false,error:(e as Error).message};}
          },
        }),
      ),
    );

    disposers.push(
      toolsCtx.tools.register(
        makeTool({
          name: 'whaledesk_propose_mutation',
          description:
            '向鲸盘工作台推送待用户确认的提案卡片，支持创建白话策略、修改策略规则升版、启停策略、新建自选分组。' + rulePatchHelp,
          parameters: {
            type: 'object',
            properties: {
              kind: {
                type: 'string',
                enum: ['create_strategy', 'update_strategy_rules', 'toggle_strategy_status', 'create_watchlist_group'],
              },
              title: { type: 'string', description: '确认卡片标题' },
              description: { type: 'string', description: '变更说明' },
              diffLines: { type: 'array', items: { type: 'string' }, description: '逐条变更预览清单' },
              payload: {
                type: 'object',
                description:
                  '按 kind 传对应字段：update_strategy_rules 传 { strategyId, patchRules, summary }；toggle_strategy_status 传 { strategyId, nextStatus: "running"|"paused" }；create_watchlist_group 传 { name, stockCodes }；create_strategy 传 { name, rawIdea, kind: "box_breakout"|"earnings_surprise", rules }。' + rulePatchHelp,
                properties: {
                  strategyId: { type: 'string' },
                  patchRules: { type: 'object', additionalProperties: true },
                  summary: { type: 'string' },
                  nextStatus: { type: 'string', enum: ['running', 'paused'] },
                  name: { type: 'string' },
                  rawIdea: { type: 'string' },
                  kind: { type: 'string', enum: ['box_breakout', 'earnings_surprise'] },
                  rules: { type: 'object', additionalProperties: true },
                  stockCodes: { type: 'array', items: { type: 'string' } },
                },
                additionalProperties: true,
              },
            },
            required: ['kind', 'title', 'diffLines', 'payload'],
            additionalProperties: true,
          },
          isConcurrencySafe: false,
          execute: (args) => {
            const kind = String(args.kind ?? '') as PendingProposal['kind'];
            if (!VALID_PROPOSAL_KINDS.has(kind)) {
              return { ok: false, error: `不支持的提案类型：${kind}` };
            }
            const payload = (
              args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload) ? args.payload : {}
            ) as Record<string, unknown>;

            // 前置拦截归档策略的修改/启停提案
            if (kind === 'update_strategy_rules' || kind === 'toggle_strategy_status') {
              const sid = String(payload.strategyId ?? '');
              const pool = latestReported?.strategies.length ? latestReported.strategies : INITIAL_STRATEGIES;
              const target = pool.find((s) => s.id === sid);
              if (!target) {
                return { ok: false, error: `未找到目标策略 ${sid}` };
              }
              if (target.status === 'archived') {
                return { ok: false, error: `策略「${target.name}」已归档封存为只读状态，不可发起修改或启停提案。` };
              }
            }

            const proposal: PendingProposal = {
              id: `prop-dsh-${Date.now()}`,
              kind,
              title: String(args.title ?? '确认变更？'),
              description: String(args.description ?? '由 DeepSeek 主对话发起的结构化提案，请核对后点击确认生效。'),
              diffLines: Array.isArray(args.diffLines) ? args.diffLines.map(String) : [],
              payload,
              status: 'pending',
            };
            enqueueCommand({
              kind: 'proposal',
              proposal,
              summary: `来自 DeepSeek 主对话的提案：${proposal.title}`,
            });
            return {
              ok: true,
              status: 'queued_for_user_confirmation',
              proposal,
              message: '已在对话流与鲸盘工作台推送待确认卡片，请提醒用户点击「确认写入并生效」后落盘。',
            };
          },
        }),
      ),
    );

    toolsCtx.effect(() => () => {
      for (const d of disposers) d();
    }, 'whaledesk: tools');
  });

  // 3. 向 DeepSeek 系统提示词注入鲸盘指导段 + 已清洗限长的动态读屏摘要
  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() => {
      const offSection = promptCtx.systemPrompt.section({
        name: 'whaledesk:guide',
        order: 168,
        text: WHALEDESK_PROMPT_GUIDE,
      });
      const offContext = promptCtx.systemPrompt.context({
        name: 'whaledesk:screen-context',
        order: 68,
        text: () => {
          const eff = getEffectiveReportedContext();
          if (!eff) return '';
          const moduleNames: Record<string, string> = {
            home: '今日首页',
            market: '行情与个股',
            strategy: '策略工坊',
            simulation: '模拟盘与信号',
            settings: '设置与数据',
          };
          const parts: string[] = [
            `[鲸盘 WhaleDesk 实时读屏] 页面: ${moduleNames[eff.activeModule] ?? sanitizePromptField(eff.activeModule, 20)}`,
          ];

          if (eff.activeModule === 'home') {
            if (eff.includeMarketOverview) {
              parts.push('大盘趋势: 上证/创业板/沪深300');
            }
            if (eff.includeDailyBriefing) {
              parts.push('AI精选: 今日最关心的3件事');
            }
            if (eff.activeWatchlistName) {
              const list = (eff.activeWatchlistStocks ?? [])
                .slice(0, 8)
                .map((s) => sanitizePromptField(s, 20))
                .filter(Boolean)
                .join('、');
              parts.push(
                `自选组: ${sanitizePromptField(eff.activeWatchlistName, 20)}${list ? `(${list})` : ''}`,
              );
            }
          } else if (eff.activeModule === 'market') {
            if (eff.stockCode) {
              parts.push(
                `标的: ${sanitizePromptField(eff.stockName, 16)}(${sanitizePromptField(eff.stockCode, 10)}) ${sanitizePromptField(eff.period, 12)}/${sanitizePromptField(eff.adjustMode, 8)}`,
              );
            }
            if (eff.selectedRange) {
              parts.push(
                `框选: ${sanitizePromptField(eff.selectedRange.startDate, 12)}~${sanitizePromptField(eff.selectedRange.endDate, 12)}(${Number(eff.selectedRange.barsCount) || 0}根)`,
              );
            }
            if (eff.activeFilingTitle) {
              parts.push(`公告: ${sanitizePromptField(eff.activeFilingTitle, 40)}`);
            }
          } else if (eff.activeModule === 'strategy') {
            if (eff.activeStrategyId) {
              parts.push(
                `策略: ${sanitizePromptField(eff.activeStrategyName, 24)}(${sanitizePromptField(eff.activeStrategyId, 32)})${eff.strategySubTab ? ` 子页:${sanitizePromptField(eff.strategySubTab, 12)}` : ''}`,
              );
            }
          } else if (eff.activeModule === 'simulation') {
            const sim = eff.simulationSummary;
            if (eff.includeSimulationPositions && sim) {
              const names = sim.positionNames.slice(0, 8).map((s) => sanitizePromptField(s, 20)).join('、');
              parts.push(`模拟持仓: ${sim.totalPositions}只${names ? `(${names})` : ''}`);
            }
            if (eff.includeSimulationSignals && sim && sim.unreadSignals > 0) {
              parts.push(`未读信号: ${sim.unreadSignals}条`);
            }
          }
          return parts.join(' | ');
        },
      });
      return () => {
        if (typeof offSection === 'function') offSection();
        if (typeof offContext === 'function') offContext();
      };
    }, 'whaledesk: system prompt');
  });
}
