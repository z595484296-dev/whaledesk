/**
 * DeepSeek Harness 原生会话快照（ConversationSnapshot）到鲸盘底部副驾（CopilotDock）的轻量投影器。
 * 保持纯函数与宽松鸭子类型，不强依赖宿主私有包导入，既支持运行时零延迟订阅，也便于单元测试验证。
 */

export interface HostTurnToolItem {
  callId: string;
  name: string;
  status: 'running' | 'done' | 'error';
  label: string;
  summary?: string;
}

export interface HostTurnFeed {
  /** 本轮唯一标识（随新提问递增变化，用于自动展开与手动收起记忆） */
  turnKey: string;
  /** 宿主当前会话是否正在执行（思考、调工具或流式输出） */
  running: boolean;
  /** 本轮用户提问纯文本 */
  userText: string;
  /** 本轮助手输出正文（已完成助手块 + 流式 partial 文本） */
  assistantText: string;
  /** 是否正处于思考阶段（尚无正文输出但正在推理或等待首个 token） */
  isReasoning: boolean;
  /** 本轮工具调用列表（按发生顺序，含已完成与执行中） */
  tools: HostTurnToolItem[];
  /** 当前最值得展示的实时状态文案（用于 0ms 状态条） */
  liveStatusText: string;
  /** 错误信息（发送失败 / 轮次异常 / Agent 报错） */
  errorText?: string;
}

export interface HostContentBlockLike {
  type?: string;
  text?: string;
}

export interface HostAssistantBlockLike {
  kind?: string;
  text?: string;
  callId?: string;
  name?: string;
  argsRaw?: string;
}

export interface HostConversationNodeLike {
  kind?: string;
  seq?: number;
  content?: readonly HostContentBlockLike[];
  blocks?: readonly HostAssistantBlockLike[];
  callId?: string;
  call?: { name?: string; argsRaw?: string } | null;
  isError?: boolean;
  message?: string;
}

export interface HostRunningToolCallLike {
  callId?: string;
  name?: string;
  argsRaw?: string;
}

export interface HostPartialAssistantLike {
  blocks?: readonly HostAssistantBlockLike[];
}

export interface HostConversationSnapshotLike {
  sessionId?: string;
  running?: boolean;
  nodes?: readonly HostConversationNodeLike[];
  partial?: HostPartialAssistantLike | null;
  runningCalls?: readonly HostRunningToolCallLike[];
  promptError?: { op?: 'send' | 'stop'; error?: { message?: string } } | null;
  lastAgentError?: string | null;
}

function safeParseArgs(argsRaw?: string): Record<string, unknown> {
  if (typeof argsRaw !== 'string' || !argsRaw.trim()) return {};
  try {
    const parsed = JSON.parse(argsRaw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function extractPlainText(content?: readonly HostContentBlockLike[]): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text ?? '')
    .join('\n')
    .trim();
}

/** 将工具名与参数转为简洁直白的中文进度/回执标签 */
export function describeHostToolCall(name: string, argsRaw?: string, running = true): string {
  const args = safeParseArgs(argsRaw);
  const query = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : '';
  const code = typeof args.code === 'string' && args.code.trim() ? args.code.trim() : '';
  const stockQuery = typeof args.stockQuery === 'string' && args.stockQuery.trim() ? args.stockQuery.trim() : '';
  const target = query || stockQuery || code;

  switch (name) {
    case 'whaledesk_get_screen_context':
      return running ? '正在读取鲸盘当前盘面上下文…' : '已读取鲸盘盘面上下文';
    case 'whaledesk_query_stock':
      return running
        ? (target ? `正在查询 ${target} 行情与箱体…` : '正在查询 A 股行情与箱体…')
        : (target ? `已获取 ${target} 行情与箱体` : '已获取个股行情');
    case 'whaledesk_control_view':
      return running ? '正在联动鲸盘盘面视图…' : '已联动鲸盘盘面';
    case 'whaledesk_screen_and_backtest':
      return running ? '正在获取日 K 并执行策略回测…' : '已完成策略回测';
    case 'whaledesk_propose_mutation':
      return running ? '正在生成策略/自选变更提案…' : '已推送确认提案';
    case 'whaledesk_chart_research':
      return running ? '正在分析框选区间走势…' : '已完成框选区间研究';
    case 'whaledesk_valuation':
      return running ? (target ? `正在查询 ${target} 估值分位…` : '正在查询估值数据…') : '已获取估值数据';
    case 'whaledesk_hithink':
      return running ? '正在检索市场广度与资讯…' : '已获取市场广度数据';
    case 'whaledesk_daily_briefing':
      if (args.action === 'save') {
        return running ? '正在保存 DeepSeek 每日精选…' : '已更新 DeepSeek 每日精选';
      }
      return running ? '正在读取真实盘面素材…' : '已读取盘面素材';
    default:
      return running ? `正在调用 ${name}…` : `已调用 ${name}`;
  }
}

/** 从工具返回 JSON 文本中提取可读的一行摘要 */
function summarizeToolResult(name: string, content?: readonly HostContentBlockLike[], isError?: boolean): string | undefined {
  const raw = extractPlainText(content);
  if (!raw) return isError ? '执行未成功' : undefined;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (isError || parsed.ok === false) {
      const err = parsed.error ?? parsed.message;
      return typeof err === 'string' && err.trim() ? err.trim() : '工具调用未成功';
    }
    if (name === 'whaledesk_control_view' && typeof parsed.executed === 'string') {
      return parsed.executed;
    }
    if (name === 'whaledesk_query_stock' && parsed.found) {
      if (parsed.source !== 'tencent') return '暂无可核实的行情';
      const stockName = typeof parsed.name === 'string' ? parsed.name : '';
      const quote = parsed.quote as { latestPrice?: number; changePct?: number } | undefined;
      if (stockName && typeof quote?.latestPrice === 'number') {
        const pct = typeof quote.changePct === 'number'
          ? ` (${quote.changePct >= 0 ? '+' : ''}${quote.changePct}%)`
          : '';
        return `${stockName} ¥${quote.latestPrice}${pct}`;
      }
    }
    if (name === 'whaledesk_propose_mutation' && parsed.proposal && typeof parsed.proposal === 'object') {
      const title = (parsed.proposal as { title?: string }).title;
      if (typeof title === 'string' && title.trim()) return `待确认：${title.trim()}`;
    }
    if (name === 'whaledesk_get_screen_context' && parsed.stock && typeof parsed.stock === 'object') {
      const st = parsed.stock as { name?: string; code?: string };
      if (st.name) return `${st.name}${st.code ? `(${st.code})` : ''}`;
    }
  } catch {
    // 非 JSON 文本直接截断
  }
  const firstLine = raw.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? '';
  return firstLine.length > 64 ? `${firstLine.slice(0, 64)}…` : firstLine || undefined;
}

/**
 * 从 DeepSeek Harness 的 ConversationSnapshot 提取最新一轮交互投影。
 * 无任何对话与运行态时返回 null（CopilotDock 保持静默态）。
 */
export function selectLatestHostTurnFeed(snapshot: HostConversationSnapshotLike | null | undefined): HostTurnFeed | null {
  if (!snapshot) return null;
  const nodes = Array.isArray(snapshot.nodes) ? snapshot.nodes : [];
  const running = Boolean(snapshot.running);
  const partial = snapshot.partial ?? null;
  const runningCalls = Array.isArray(snapshot.runningCalls) ? snapshot.runningCalls : [];

  let lastUserIdx = -1;
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const kind = nodes[i]?.kind;
    if (kind === 'user' || kind === 'steering') {
      lastUserIdx = i;
      break;
    }
  }

  const promptErrorMsg = snapshot.promptError
    ? (snapshot.promptError.error?.message || (snapshot.promptError.op === 'stop' ? '停止失败' : '发送失败'))
    : undefined;
  const fallbackAgentError = typeof snapshot.lastAgentError === 'string' && snapshot.lastAgentError.trim()
    ? snapshot.lastAgentError.trim()
    : undefined;

  if (lastUserIdx < 0 && !running && !partial && runningCalls.length === 0 && !promptErrorMsg && !fallbackAgentError) {
    return null;
  }

  const userNode = lastUserIdx >= 0 ? nodes[lastUserIdx] : undefined;
  const userText = extractPlainText(userNode?.content);
  const turnKey = userNode
    ? `u-${userNode.seq ?? lastUserIdx}`
    : (running ? 'running-initial' : 'error-initial');

  const assistantChunks: string[] = [];
  const toolsById = new Map<string, HostTurnToolItem>();
  let sawReasoning = false;
  let errorText: string | undefined = promptErrorMsg;

  const tailNodes = lastUserIdx >= 0 ? nodes.slice(lastUserIdx + 1) : nodes;
  for (const node of tailNodes) {
    if (!node) continue;
    if (node.kind === 'assistant' && Array.isArray(node.blocks)) {
      for (const blk of node.blocks) {
        if (blk?.kind === 'text' && typeof blk.text === 'string' && blk.text.trim()) {
          assistantChunks.push(blk.text);
        } else if (blk?.kind === 'reasoning' && typeof blk.text === 'string' && blk.text.trim()) {
          sawReasoning = true;
        }
      }
    } else if (node.kind === 'tool-result') {
      const callId = String(node.callId ?? `res-${node.seq ?? toolsById.size}`);
      const toolName = String(node.call?.name ?? 'tool');
      const isErr = Boolean(node.isError);
      toolsById.set(callId, {
        callId,
        name: toolName,
        status: isErr ? 'error' : 'done',
        label: describeHostToolCall(toolName, node.call?.argsRaw, false),
        summary: summarizeToolResult(toolName, node.content, isErr),
      });
    } else if (node.kind === 'turn-error' && typeof node.message === 'string' && node.message.trim()) {
      errorText = node.message.trim();
    } else if (node.kind === 'turn-max-tokens') {
      assistantChunks.push('（已达到单轮输出上限）');
    }
  }

  if (partial && Array.isArray(partial.blocks)) {
    for (const blk of partial.blocks) {
      if (blk?.kind === 'text' && typeof blk.text === 'string' && blk.text) {
        assistantChunks.push(blk.text);
      } else if (blk?.kind === 'reasoning' && typeof blk.text === 'string' && blk.text.trim()) {
        sawReasoning = true;
      }
    }
  }

  for (const call of runningCalls) {
    const callId = String(call?.callId ?? `run-${toolsById.size}`);
    const toolName = String(call?.name ?? 'tool');
    toolsById.set(callId, {
      callId,
      name: toolName,
      status: 'running',
      label: describeHostToolCall(toolName, call?.argsRaw, true),
    });
  }

  if (!errorText && fallbackAgentError) {
    errorText = fallbackAgentError;
  }

  const assistantText = assistantChunks.join('\n\n').trim();
  const tools = [...toolsById.values()];
  const activeTool = [...tools].reverse().find((t) => t.status === 'running');
  const isReasoning = running && !assistantText && !activeTool && (sawReasoning || tools.length === 0);

  let liveStatusText = 'DeepSeek 已回复';
  if (errorText) {
    liveStatusText = `提示：${errorText}`;
  } else if (activeTool) {
    liveStatusText = activeTool.label;
  } else if (running && assistantText) {
    liveStatusText = 'DeepSeek 正在回答…';
  } else if (running) {
    liveStatusText = 'DeepSeek 思考中…';
  } else if (!assistantText && tools.length > 0) {
    const lastTool = tools[tools.length - 1];
    liveStatusText = lastTool.summary ? `${lastTool.label} · ${lastTool.summary}` : lastTool.label;
  }

  return {
    turnKey,
    running,
    userText,
    assistantText,
    isReasoning,
    tools,
    liveStatusText,
    errorText,
  };
}
