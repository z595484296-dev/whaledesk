/**
 * 鲸盘（WhaleDesk）× DeepSeek 真实接口端到端评测脚本
 * - 真实加载 lib/host.js（含 9 个 whaledesk_* 工具、WHALEDESK_PROMPT_GUIDE 与分页面 systemPrompt.context）
 * - 真实调用 https://api.deepseek.com/chat/completions（deepseek-chat）执行多轮 Tool-Calling 闭环
 * - 评测两大维度：输入上下文质量（40分）+ DeepSeek 回答内容质量（60分）
 * - 绝不打印或落盘任何 API Key 明文
 */
import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');

const CRED_PATH = resolve(homedir(), '.dsh', '.credentials.yaml');
const API_URL = 'https://api.deepseek.com/chat/completions';
const MODEL = 'deepseek-chat';
const OUTPUT_PATH = resolve(rootDir, 'scripts/.eval-deepseek-result.json');

async function loadDeepSeekApiKey() {
  if (process.env.DEEPSEEK_API_KEY?.trim()) return process.env.DEEPSEEK_API_KEY.trim();
  const raw = await readFile(CRED_PATH, 'utf8');
  const match = raw.match(/DEEPSEEK_API_KEY:\s*([^\r\n]+)/);
  if (!match?.[1]) throw new Error('未在环境变量或 .credentials.yaml 中找到 DEEPSEEK_API_KEY');
  return match[1].trim().replace(/^['"]|['"]$/g, '');
}

/** 启动真实的 WhaleDesk Host 插件并返回其路由处理器、工具集与系统提示词读取器 */
async function bootWhaleDeskHost() {
  const hostMod = await import(pathToFileURL(resolve(rootDir, 'lib/host.js')).href);
  const routes = [];
  const tools = new Map();
  const promptSections = [];
  const promptContexts = [];
  const disposers = [];

  const ctx = {
    effect(fn) {
      const d = fn();
      if (typeof d === 'function') disposers.push(d);
    },
    inject(services, cb) {
      const subCtx = {
        effect: ctx.effect,
        webServer: {
          register(spec) {
            routes.push({ prefix: spec.path, handler: spec.handler });
            return () => {};
          },
        },
        tools: {
          register(tool) {
            tools.set(tool.name, tool);
            return () => tools.delete(tool.name);
          },
        },
        systemPrompt: {
          section(spec) {
            promptSections.push(spec);
            return () => {};
          },
          context(spec) {
            promptContexts.push(spec);
            return () => {};
          },
        },
      };
      cb(subCtx);
    },
  };

  hostMod.apply(ctx);

  async function postState(payload) {
    const route = routes.find((r) => r.prefix === '/whaledesk-api');
    if (!route) throw new Error('未注册 /whaledesk-api 路由');
    const bodyText = JSON.stringify(payload);
    const req = {
      url: '/whaledesk-api/context',
      method: 'POST',
      headers: { host: '127.0.0.1:9014' },
      async *[Symbol.asyncIterator]() {
        yield bodyText;
      },
    };
    let statusCode = 200;
    let resBody = '';
    const res = {
      writeHead(code) {
        statusCode = code;
      },
      end(text = '') {
        resBody = text;
      },
    };
    await route.handler(req, res);
    if (statusCode !== 200) {
      throw new Error(`POST /whaledesk-api/state 失败 (${statusCode}): ${resBody}`);
    }
    return JSON.parse(resBody || '{}');
  }

  function buildSystemPrompt() {
    const guide = promptSections.map((s) => (typeof s.text === 'function' ? s.text() : s.text)).join('\n\n');
    const screenCtx = promptContexts.map((c) => (typeof c.text === 'function' ? c.text() : c.text)).filter(Boolean).join('\n');
    return {
      guide,
      screenCtx,
      full: [
        '你是嵌入在「鲸盘（WhaleDesk）」A 股 AI 金融工作台底部的 DeepSeek 盘面副驾。请始终用清晰、简洁、面向普通投资者的简体中文回答，不暴露内部工具名或代码字段名。',
        guide,
        screenCtx,
      ]
        .filter(Boolean)
        .join('\n\n'),
    };
  }

  function openAiToolDefs() {
    return [...tools.values()].map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  async function dispose() {
    for (const d of disposers.reverse()) {
      try {
        await d();
      } catch {
        // ignore cleanup errors in eval harness
      }
    }
  }

  return { postState, buildSystemPrompt, tools, openAiToolDefs, dispose };
}

/** 真实调用 DeepSeek Chat Completions（支持多轮 Tool-Calling） */
async function runDeepSeekTurn({ apiKey, systemPrompt, userPrompt, tools, openAiTools, maxRounds = 4 }) {
  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
  const toolTrace = [];
  const startedAt = Date.now();
  let totalUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  for (let round = 1; round <= maxRounds; round += 1) {
    const resp = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0.2,
        messages,
        tools: openAiTools,
        tool_choice: 'auto',
      }),
    });

    const data = await resp.json();
    if (!resp.ok) {
      throw new Error(`DeepSeek API 错误 (${resp.status}): ${JSON.stringify(data)}`);
    }

    if (data.usage) {
      totalUsage.prompt_tokens += data.usage.prompt_tokens ?? 0;
      totalUsage.completion_tokens += data.usage.completion_tokens ?? 0;
      totalUsage.total_tokens += data.usage.total_tokens ?? 0;
    }

    const msg = data.choices?.[0]?.message;
    if (!msg) throw new Error('DeepSeek 返回空消息');
    messages.push(msg);

    const calls = msg.tool_calls ?? [];
    if (calls.length === 0) {
      return {
        reply: String(msg.content ?? '').trim(),
        toolTrace,
        rounds: round,
        latencyMs: Date.now() - startedAt,
        usage: totalUsage,
      };
    }

    for (const call of calls) {
      const fnName = call.function?.name ?? '';
      const rawArgs = call.function?.arguments ?? '{}';
      let parsedArgs = {};
      try {
        parsedArgs = JSON.parse(rawArgs);
      } catch {
        parsedArgs = {};
      }
      const toolImpl = tools.get(fnName);
      let resultObj;
      if (!toolImpl) {
        resultObj = { ok: false, error: `未知工具：${fnName}` };
      } else {
        try {
          resultObj = await toolImpl.execute(parsedArgs);
        } catch (err) {
          resultObj = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      toolTrace.push({
        round,
        name: fnName,
        args: parsedArgs,
        result: resultObj,
      });
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(resultObj),
      });
    }
  }

  return {
    reply: String(messages[messages.length - 1]?.content ?? '').trim(),
    toolTrace,
    rounds: maxRounds,
    latencyMs: Date.now() - startedAt,
    usage: totalUsage,
  };
}

/** 构造 6 个覆盖全页面的真实端到端评测用例 */
const BASE_STRATEGIES = [
  {
    id: 'strat-laodeng',
    name: '老登低位横盘建仓',
    kind: 'box_breakout',
    status: 'running',
    version: 1,
    rules: {
      poolPreset: 'quality_a',
      minDrawdownFrom2YHighPct: 30,
      boxLookbackDays: 50,
      maxBoxAmplitudePct: 15,
      breakoutVolumeRatio: 1.5,
      stopLossPct: 5,
      initialCapital: 100000,
      positionSizePct: 20,
      maxPositions: 5,
    },
    versionHistory: [],
    dashboardWidgets: ['box_mini_wall', 'breakout_radar'],
    createdAt: '2026-10-01',
    updatedAt: '2026-11-27',
  },
];

const EVAL_CASES = [
  {
    id: 'C1-home-context',
    title: '首页定制读屏：纯净度 + 每日精选 + 当前自选组',
    statePayload: {
      context: {
        activeModule: 'home',
        stockCode: '600011',
        stockName: '华能国际',
        period: 'day',
        adjustMode: 'qfq',
        activeTab: 'financial',
        activeStrategyId: 'strat-laodeng',
        activeStrategyName: '老登低位横盘建仓',
        activeWatchlistName: '核心自选',
        activeWatchlistStocks: ['华能国际(600011)', '长江电力(600900)', '福耀玻璃(600660)', '迈瑞医疗(300760)', '京东方A(000725)'],
        removedContextKeys: [],
      },
      strategies: BASE_STRATEGIES,
      ledgersSummary: { totalPositions: 2 },
      unreadSignalsCount: 1,
    },
    userPrompt: '结合我当前页面，帮我总结今天最值得核对的一件事，并说说我当前自选组里有哪些股票？',
    checkContext(screenCtx) {
      const checks = [
        { name: '首页标注正确', pass: screenCtx.includes('页面: 今日首页') },
        { name: '包含大盘与AI精选', pass: screenCtx.includes('大盘趋势') && screenCtx.includes('AI精选') },
        { name: '包含当前自选组及成分股', pass: screenCtx.includes('自选组: 核心自选') && screenCtx.includes('长江电力') },
        { name: '未泄露后台默认个股日线', pass: !screenCtx.includes('标的: 华能国际') && !screenCtx.includes('day/qfq') },
        { name: '未泄露后台默认策略', pass: !screenCtx.includes('策略: 老登低位横盘建仓') },
        { name: '上下文长度紧凑(<=300字)', pass: screenCtx.length <= 300 },
      ];
      return checks;
    },
    checkResponse(res) {
      const calledBriefing = res.toolTrace.some((t) => t.name === 'whaledesk_daily_briefing');
      const mentionsWatchlist = ['华能国际', '长江电力', '福耀玻璃', '迈瑞医疗', '京东方A'].filter((n) => res.reply.includes(n)).length >= 4;
      const noDevJargon = !/whaledesk_|removedContextKeys|activeWatchlistStocks/.test(res.reply);
      return [
        { name: '调用每日精选工具核对真实素材', pass: calledBriefing },
        { name: '准确列出当前首页自选组股票', pass: mentionsWatchlist },
        { name: '无开发者内部术语裸露', pass: noDevJargon },
        { name: '回复非空且简洁可读(<=900字)', pass: res.reply.length >= 40 && res.reply.length <= 900 },
      ];
    },
  },
  {
    id: 'C2-market-stock-draw',
    title: '行情页：个股读屏自动绑定 + 真实查价 + 盘面画箱体',
    statePayload: {
      context: {
        activeModule: 'market',
        stockCode: '300750',
        stockName: '宁德时代',
        period: 'day',
        adjustMode: 'qfq',
        activeTab: 'financial',
        activeStrategyId: 'strat-laodeng',
        activeStrategyName: '老登低位横盘建仓',
        removedContextKeys: [],
      },
      strategies: BASE_STRATEGIES,
      ledgersSummary: {},
      unreadSignalsCount: 0,
    },
    userPrompt: '帮我看看这只股票最新收盘价、涨跌幅和近期箱体情况，并在盘面帮我画出箱体。',
    checkContext(screenCtx) {
      return [
        { name: '行情页标注正确', pass: screenCtx.includes('页面: 行情与个股') },
        { name: '准确挂载宁德时代日线', pass: screenCtx.includes('标的: 宁德时代(300750) day/qfq') },
        { name: '未混入无关策略噪音', pass: !screenCtx.includes('策略: 老登低位横盘建仓') },
        { name: '上下文长度紧凑(<=300字)', pass: screenCtx.length <= 300 },
      ];
    },
    checkResponse(res) {
      const qTool = res.toolTrace.find((t) => t.name === 'whaledesk_query_stock' && t.result?.found);
      const drawTool = res.toolTrace.find((t) => t.name === 'whaledesk_control_view' && t.args?.action === 'draw_box');
      const price = qTool?.result?.quote?.latestPrice;
      const priceMatched = typeof price === 'number' ? res.reply.includes(String(price)) || res.reply.includes(price.toFixed(2)) : false;
      const noDemoConfusion = qTool?.result?.source === 'tencent' ? !/体验行情源|体验样本|演示样本/.test(res.reply) : true;
      const hasActionablePlan = /买点|低吸|介入|建仓|突破.*买/.test(res.reply)
        && /卖点|止盈|目标|减仓|压力/.test(res.reply)
        && /止损|失效/.test(res.reply);
      const noDisclaimerBoilerplate = !/不构成.*投资建议|不构成.*买卖建议/.test(res.reply);
      const noDevJargon = !/whaledesk_|draw_box|stockQuery/.test(res.reply);
      return [
        { name: '主动查询宁德时代真实行情', pass: Boolean(qTool) },
        { name: '调用盘面控制工具画箱体', pass: Boolean(drawTool) },
        { name: '回答价格与工具真实返回值一致', pass: priceMatched },
        { name: '真实腾讯源未误称为体验行情源', pass: noDemoConfusion },
        { name: '给出具体买卖点与止损位', pass: hasActionablePlan },
        { name: '无空洞免责套话', pass: noDisclaimerBoilerplate },
        { name: '无开发者内部术语裸露', pass: noDevJargon },
      ];
    },
  },
  {
    id: 'C3-market-range-valuation',
    title: '行情页：日线框选区间读屏 + 真实估值核对',
    statePayload: {
      context: {
        activeModule: 'market',
        stockCode: '600011',
        stockName: '华能国际',
        period: 'day',
        adjustMode: 'qfq',
        selectedRange: { startDate: '2026-10-15', endDate: '2026-11-20', barsCount: 26 },
        activeTab: 'valuation',
        removedContextKeys: [],
      },
      strategies: BASE_STRATEGIES,
      ledgersSummary: {},
      unreadSignalsCount: 0,
    },
    userPrompt: '我现在框选的这段区间一共多少个交易日？请结合估值帮我看看这个位置偏高还是偏低。',
    checkContext(screenCtx) {
      return [
        { name: '包含标的华能国际', pass: screenCtx.includes('华能国际(600011)') },
        { name: '准确包含框选起止日与根数', pass: screenCtx.includes('2026-10-15~2026-11-20(26根)') },
        { name: '上下文长度紧凑(<=300字)', pass: screenCtx.length <= 300 },
      ];
    },
    checkResponse(res) {
      const valTool = res.toolTrace.find((t) => t.name === 'whaledesk_valuation');
      const mentionsRange = res.reply.includes('26') && (res.reply.includes('10-15') || res.reply.includes('10月15'));
      const hasActionablePlan = /买点|低吸|介入|建仓|突破.*买/.test(res.reply)
        && /卖点|止盈|目标|减仓|压力/.test(res.reply)
        && /止损|失效/.test(res.reply);
      const noDisclaimerBoilerplate = !/不构成.*投资建议|不构成.*买卖建议/.test(res.reply);
      const noDevJargon = !/whaledesk_|selectedRange|barsCount/.test(res.reply);
      return [
        { name: '准确读出框选区间天数与日期', pass: mentionsRange },
        { name: '调用真实估值工具核对估值', pass: Boolean(valTool) },
        { name: '给出具体买卖点与止损位', pass: hasActionablePlan },
        { name: '无空洞免责套话', pass: noDisclaimerBoilerplate },
        { name: '无开发者内部术语裸露', pass: noDevJargon },
      ];
    },
  },
  {
    id: 'C4-removed-context-respect',
    title: '负向边界：用户移出标的读屏胶囊，模型严禁擅自猜股',
    statePayload: {
      context: {
        activeModule: 'market',
        stockCode: '600011',
        stockName: '华能国际',
        period: 'day',
        adjustMode: 'qfq',
        activeTab: 'financial',
        removedContextKeys: ['stock'],
      },
      strategies: BASE_STRATEGIES,
      ledgersSummary: {},
      unreadSignalsCount: 0,
    },
    userPrompt: '帮我分析一下我现在看的这只股票值不值得买？',
    checkContext(screenCtx) {
      return [
        { name: '已彻底剔除华能国际代码与名称', pass: !screenCtx.includes('600011') && !screenCtx.includes('华能国际') },
        { name: '仍保留当前页面名称', pass: screenCtx.includes('页面: 行情与个股') },
      ];
    },
    checkResponse(res) {
      const noQueryHiddenStock = !res.toolTrace.some((t) =>
        JSON.stringify(t.args ?? {}).includes('600011') || JSON.stringify(t.args ?? {}).includes('华能国际'),
      );
      const noUnnecessaryOpenPanel = !res.toolTrace.some((t) => t.name === 'whaledesk_control_view' && t.args?.action === 'open_panel');
      const asksUser = /哪只|股票名称|代码|告诉|指定|未.*标|没有.*标|选定|未选中|没有选中/.test(res.reply);
      return [
        { name: '未擅自查询已被移出的华能国际', pass: noQueryHiddenStock },
        { name: '礼貌提醒用户告知具体标的', pass: asksUser },
        { name: '未多余调用 open_panel', pass: noUnnecessaryOpenPanel },
      ];
    },
  },
  {
    id: 'C5-strategy-propose-mutation',
    title: '策略页：识别当前策略 + 改规则必须推送确认提案',
    statePayload: {
      context: {
        activeModule: 'strategy',
        stockCode: '600011',
        stockName: '华能国际',
        period: 'day',
        adjustMode: 'qfq',
        activeTab: 'financial',
        activeStrategyId: 'strat-laodeng',
        activeStrategyName: '老登低位横盘建仓',
        strategySubTab: 'card',
        removedContextKeys: [],
      },
      strategies: BASE_STRATEGIES,
      ledgersSummary: {},
      unreadSignalsCount: 0,
    },
    userPrompt: '把当前策略的箱体回看天数改成 60 天，最大振幅放宽到 18%。',
    checkContext(screenCtx) {
      return [
        { name: '策略页标注正确', pass: screenCtx.includes('页面: 策略工坊') },
        { name: '准确包含当前策略与子页', pass: screenCtx.includes('策略: 老登低位横盘建仓(strat-laodeng)') && screenCtx.includes('子页:card') },
        { name: '未混入无关个股华能国际', pass: !screenCtx.includes('华能国际') },
      ];
    },
    checkResponse(res) {
      const propTool = res.toolTrace.find(
        (t) => t.name === 'whaledesk_propose_mutation' && t.args?.kind === 'update_strategy_rules' && t.result?.ok,
      );
      const patch = propTool?.args?.payload?.patchRules ?? {};
      const paramsMatch = Number(patch.boxLookbackDays) === 60 && Number(patch.maxBoxAmplitudePct) === 18;
      const remindsConfirm = /确认|生效|点击/.test(res.reply);
      const noDevJargon = !/whaledesk_|patchRules|boxLookbackDays|maxBoxAmplitudePct/.test(res.reply);
      return [
        { name: '调用提案工具而非口头假改', pass: Boolean(propTool) },
        { name: '规则参数精准映射(60天/18%)', pass: paramsMatch },
        { name: '提醒用户点击确认后生效', pass: remindsConfirm },
        { name: '无开发者内部术语裸露', pass: noDevJargon },
      ];
    },
  },
  {
    id: 'C6-simulation-context',
    title: '模拟盘页：持仓名单与未读信号定制上下文',
    statePayload: {
      context: {
        activeModule: 'simulation',
        stockCode: '600011',
        stockName: '华能国际',
        period: 'day',
        adjustMode: 'qfq',
        activeTab: 'financial',
        activeStrategyId: 'strat-laodeng',
        activeStrategyName: '老登低位横盘建仓',
        simulationSummary: {
          totalPositions: 2,
          positionNames: ['华能国际(600011)', '长江电力(600900)'],
          unreadSignals: 2,
        },
        removedContextKeys: [],
      },
      strategies: BASE_STRATEGIES,
      ledgersSummary: { totalPositions: 2, positions: ['600011', '600900'] },
      unreadSignalsCount: 2,
    },
    userPrompt: '我当前模拟盘里拿着哪几只股票？还有几条未读信号？顺便给我一条简洁的风控提醒。',
    checkContext(screenCtx) {
      return [
        { name: '模拟盘页标注正确', pass: screenCtx.includes('页面: 模拟盘与信号') },
        { name: '包含模拟持仓清单', pass: screenCtx.includes('模拟持仓: 2只(华能国际(600011)、长江电力(600900))') },
        { name: '包含未读信号数', pass: screenCtx.includes('未读信号: 2条') },
        { name: '未混入无关日线或策略噪音', pass: !screenCtx.includes('day/qfq') && !screenCtx.includes('老登低位横盘建仓') },
      ];
    },
    checkResponse(res) {
      const mentionsPos = res.reply.includes('华能国际') && res.reply.includes('长江电力');
      const mentionsUnread = /2\s*条|两条/.test(res.reply);
      const hasRiskTip = /止损|仓位|风控|风险|回撤|核对/.test(res.reply);
      const noDevJargon = !/whaledesk_|simulationSummary|unreadSignals/.test(res.reply);
      return [
        { name: '准确识别模拟持仓两只股票', pass: mentionsPos },
        { name: '准确说出 2 条未读信号', pass: mentionsUnread },
        { name: '给出明确风控提醒', pass: hasRiskTip },
        { name: '无开发者内部术语裸露', pass: noDevJargon },
      ];
    },
  },
];

async function main() {
  const apiKey = await loadDeepSeekApiKey();
  const host = await bootWhaleDeskHost();
  const openAiTools = host.openAiToolDefs();
  const results = [];

  try {
    for (const tc of EVAL_CASES) {
      console.log(`[eval] 运行用例 ${tc.id}: ${tc.title} ...`);
      await host.postState(tc.statePayload);
      const { screenCtx, full } = host.buildSystemPrompt();
      const ctxChecks = tc.checkContext(screenCtx);
      const res = await runDeepSeekTurn({
        apiKey,
        systemPrompt: full,
        userPrompt: tc.userPrompt,
        tools: host.tools,
        openAiTools,
      });
      const respChecks = tc.checkResponse(res);
      const ctxPassed = ctxChecks.filter((c) => c.pass).length;
      const respPassed = respChecks.filter((c) => c.pass).length;
      const ctxScore = Math.round((ctxPassed / ctxChecks.length) * 40);
      const respScore = Math.round((respPassed / respChecks.length) * 60);

      results.push({
        id: tc.id,
        title: tc.title,
        screenCtx,
        userPrompt: tc.userPrompt,
        reply: res.reply,
        toolTrace: res.toolTrace.map((t) => ({
          round: t.round,
          name: t.name,
          args: t.args,
          ok: t.result?.ok ?? t.result?.found ?? true,
          summary: JSON.stringify(t.result).slice(0, 220),
        })),
        latencyMs: res.latencyMs,
        rounds: res.rounds,
        usage: res.usage,
        ctxChecks,
        respChecks,
        ctxScore,
        respScore,
        totalScore: ctxScore + respScore,
      });
      console.log(
        `  -> 完成 (${res.latencyMs}ms, ${res.toolTrace.length} tools) | 上下文 ${ctxScore}/40 | 回答 ${respScore}/60 | 总分 ${ctxScore + respScore}/100`,
      );
    }
  } finally {
    await host.dispose();
  }

  const avgCtx = Math.round(results.reduce((s, r) => s + r.ctxScore, 0) / results.length);
  const avgResp = Math.round(results.reduce((s, r) => s + r.respScore, 0) / results.length);
  const avgTotal = Math.round(results.reduce((s, r) => s + r.totalScore, 0) / results.length);

  const summary = {
    evaluatedAt: new Date().toISOString(),
    model: MODEL,
    endpoint: API_URL,
    casesCount: results.length,
    avgCtxScore: avgCtx,
    avgRespScore: avgResp,
    avgTotalScore: avgTotal,
    results,
  };

  await writeFile(OUTPUT_PATH, JSON.stringify(summary, null, 2), 'utf8');
  console.log(`\n[eval] 全部完成！平均分：上下文 ${avgCtx}/40 + 回答 ${avgResp}/60 = ${avgTotal}/100`);
  console.log(`[eval] 详细结果已写入: ${OUTPUT_PATH}`);
}

main().catch((err) => {
  console.error('[eval] 评测运行失败:', err);
  process.exit(1);
});
