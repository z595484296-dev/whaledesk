import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  Loader2,
  MessageSquare,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import type { HostTurnFeed } from '../plugin/hostFeed';
import { useWorkbench } from '../store/useWorkbenchStore';

export interface CopilotDockProps {
  /** 来自 DeepSeek Harness 当前会话的最新一轮实时投影 */
  hostFeed?: HostTurnFeed | null;
  /** 切回 DeepSeek 原生「对话」Tab */
  onSwitchToHostChat?: () => void;
}

interface QuickPromptChip {
  label: string;
  prompt: string;
}

/** 轻量正文渲染：保留分段、列表、加粗与行内代码，不引入重型 Markdown 解析依赖 */
const LightweightReplyBody: React.FC<{ text: string }> = ({ text }) => {
  const lines = useMemo(() => text.split(/\r?\n/), [text]);

  const renderInline = (line: string) => {
    const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
    return parts.map((part, idx) => {
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        return (
          <code
            key={idx}
            className="rounded bg-(--wd-recess) px-1 py-0.5 font-mono text-[11.5px] text-(--wd-accent)"
          >
            {part.slice(1, -1)}
          </code>
        );
      }
      if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
        return (
          <strong key={idx} className="font-semibold text-(--wd-ink)">
            {part.slice(2, -2)}
          </strong>
        );
      }
      return <React.Fragment key={idx}>{part}</React.Fragment>;
    });
  };

  return (
    <div className="[overflow-wrap:anywhere] space-y-1.5 text-[12.5px] leading-relaxed text-(--wd-body)">
      {lines.map((rawLine, idx) => {
        const trimmed = rawLine.trim();
        if (!trimmed) return <div key={idx} className="h-1" />;
        const heading = trimmed.match(/^#{1,3}\s+(.+)$/);
        if (heading) {
          return (
            <div key={idx} className="pt-0.5 text-[13px] font-semibold text-(--wd-ink)">
              {renderInline(heading[1])}
            </div>
          );
        }
        const bullet = trimmed.match(/^[-*•]\s+(.+)$/);
        if (bullet) {
          return (
            <div key={idx} className="flex items-start gap-1.5 pl-1">
              <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-(--wd-muted)" />
              <span className="min-w-0 flex-1">{renderInline(bullet[1])}</span>
            </div>
          );
        }
        return (
          <p key={idx} className="whitespace-pre-wrap break-words">
            {renderInline(rawLine)}
          </p>
        );
      })}
    </div>
  );
};

/**
 * 鲸盘底部盘面副驾停靠区（Copilot Dock）：
 * - 紧贴 DeepSeek Harness 底部共享输入框上沿
 * - 承接当前会话 0ms 实时状态条与可收起流式回复浮卡，消除“发完石沉大海”的割裂感
 * - 下沉读屏上下文胶囊并提供随当前页面/框选态动态变化的快捷追问
 */
export const CopilotDock: React.FC<CopilotDockProps> = ({ hostFeed, onSwitchToHostChat }) => {
  const {
    activeModule,
    contextSnapshot,
    removeContextKey,
    restoreAllContextKeys,
    sendToHostChat,
    focusChatWithTemplate,
    showToast,
  } = useWorkbench();

  // 记录用户在本轮的显式折叠/隐藏操作，避免流式输出时反复强行弹起
  const [expanded, setExpanded] = useState(false);
  const [dismissedTurnKey, setDismissedTurnKey] = useState<string | null>(null);
  const userCollapsedTurnRef = useRef<string | null>(null);
  const initialTurnKeyRef = useRef<string | null | undefined>(undefined);
  const prevTurnKeyRef = useRef<string | null>(null);
  const prevRunningRef = useRef<boolean>(false);

  // 智能贴底滚动：仅当用户本来处于底部时自动跟随流式文本
  const bodyScrollRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    const turnKey = hostFeed?.turnKey ?? null;
    const isRunning = Boolean(hostFeed?.running);
    const hasRichOutput = Boolean(hostFeed?.assistantText || hostFeed?.errorText || (hostFeed?.tools.length ?? 0) > 0);

    // 首次挂载：如果会话本身静止，绝不自动弹出大卡片遮挡 K 线（仅以轻量折叠条呈现）
    if (initialTurnKeyRef.current === undefined) {
      initialTurnKeyRef.current = turnKey;
      prevTurnKeyRef.current = turnKey;
      prevRunningRef.current = isRunning;
      if (isRunning && hasRichOutput) {
        setExpanded(true);
      }
      return;
    }

    if (!turnKey) {
      prevTurnKeyRef.current = null;
      prevRunningRef.current = false;
      setExpanded(false);
      return;
    }

    const isNewTurn = turnKey !== prevTurnKeyRef.current;
    const justStartedRunning = isRunning && !prevRunningRef.current;

    if (isNewTurn) {
      setDismissedTurnKey(null);
      userCollapsedTurnRef.current = null;
      stickToBottomRef.current = true;
      // 新提问发出：若已有输出则直接展开，否则先展示轻量进度条，待出正文时再平滑展开
      setExpanded(hasRichOutput);
    } else if (justStartedRunning) {
      setDismissedTurnKey(null);
      userCollapsedTurnRef.current = null;
      stickToBottomRef.current = true;
    } else if (hasRichOutput && userCollapsedTurnRef.current !== turnKey && dismissedTurnKey !== turnKey) {
      // 本轮刚有流式正文/工具结果到达且用户未主动收起 → 自动展开承接
      if (isRunning || turnKey !== initialTurnKeyRef.current) {
        setExpanded(true);
      }
    }

    prevTurnKeyRef.current = turnKey;
    prevRunningRef.current = isRunning;
  }, [hostFeed?.turnKey, hostFeed?.running, hostFeed?.assistantText, hostFeed?.errorText, hostFeed?.tools.length, dismissedTurnKey]);

  // 流式输出贴底跟随（遵循 prefers-reduced-motion）
  useEffect(() => {
    const el = bodyScrollRef.current;
    if (!expanded || !el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [expanded, hostFeed?.assistantText, hostFeed?.tools.length]);

  // 非输入态按 Esc 收起已展开浮卡
  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.key !== 'Escape') return;
      const target = (typeof e.composedPath === 'function' ? e.composedPath()[0] : e.target) as HTMLElement | null;
      const tag = (target?.tagName ?? '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;
      e.preventDefault();
      if (hostFeed?.turnKey) userCollapsedTurnRef.current = hostFeed.turnKey;
      setExpanded(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [expanded, hostFeed?.turnKey]);

  const removedSet = useMemo(
    () => new Set(contextSnapshot.removedContextKeys),
    [contextSnapshot.removedContextKeys],
  );

  // 按当前所在页面定制读屏胶囊（眼前看到什么，就只挂载什么）
  const pageContextChips = useMemo(() => {
    const chips: { key: string; label: string; sub?: string; accent?: boolean }[] = [];
    const periodLabelMap: Record<string, string> = {
      intraday: '分时',
      day: '日线',
      week: '周线',
      month: '月线',
      '60m': '60分',
    };
    const subTabLabelMap: Record<string, string> = {
      dashboard: '专属看板',
      card: '规则卡',
      screen: '选股结果',
      backtest: '历史回测',
    };

    if (activeModule === 'home') {
      if (!removedSet.has('market_overview')) {
        chips.push({ key: 'market_overview', label: '大盘趋势' });
      }
      if (!removedSet.has('daily_briefing')) {
        chips.push({ key: 'daily_briefing', label: '今日 AI 精选' });
      }
      if (!removedSet.has('watchlist') && contextSnapshot.activeWatchlistName) {
        const cnt = contextSnapshot.activeWatchlistStocks?.length ?? 0;
        chips.push({
          key: 'watchlist',
          label: `自选：${contextSnapshot.activeWatchlistName}`,
          sub: cnt > 0 ? `${cnt}只` : undefined,
        });
      }
    } else if (activeModule === 'market') {
      if (!removedSet.has('stock') && contextSnapshot.stockName) {
        chips.push({
          key: 'stock',
          label: contextSnapshot.stockName,
          sub: periodLabelMap[contextSnapshot.period] ?? contextSnapshot.period,
        });
      }
      if (!removedSet.has('range') && contextSnapshot.selectedRange) {
        const { startDate, endDate, barsCount } = contextSnapshot.selectedRange;
        chips.push({
          key: 'range',
          label: `框选 ${startDate.slice(5)}~${endDate.slice(5)} (${barsCount}日)`,
          accent: true,
        });
      }
      if (!removedSet.has('filing') && (contextSnapshot.activeFilingTitle || contextSnapshot.activeFilingId)) {
        chips.push({
          key: 'filing',
          label: contextSnapshot.activeFilingTitle ? `公告：${contextSnapshot.activeFilingTitle}` : '公告原文',
        });
      }
    } else if (activeModule === 'strategy') {
      if (!removedSet.has('strategy') && contextSnapshot.activeStrategyName) {
        chips.push({
          key: 'strategy',
          label: contextSnapshot.activeStrategyName,
          sub: contextSnapshot.strategySubTab ? subTabLabelMap[contextSnapshot.strategySubTab] : undefined,
        });
      }
    } else if (activeModule === 'simulation') {
      const sim = contextSnapshot.simulationSummary;
      if (!removedSet.has('simulation_positions')) {
        chips.push({
          key: 'simulation_positions',
          label: '模拟持仓',
          sub: `${sim?.totalPositions ?? 0}只`,
        });
      }
      if (!removedSet.has('simulation_signals') && (sim?.unreadSignals ?? 0) > 0) {
        chips.push({
          key: 'simulation_signals',
          label: '未读信号',
          sub: `${sim?.unreadSignals ?? 0}条`,
          accent: true,
        });
      }
    } else if (activeModule === 'settings') {
      if (!removedSet.has('settings_page')) {
        chips.push({ key: 'settings_page', label: '设置与数据源' });
      }
    }
    return chips;
  }, [activeModule, contextSnapshot, removedSet]);

  const hasRemovedOnCurrentPage = useMemo(() => {
    const keysByModule: Record<string, string[]> = {
      home: ['market_overview', 'daily_briefing', 'watchlist'],
      market: ['stock', 'range', 'filing'],
      strategy: ['strategy'],
      simulation: ['simulation_positions', 'simulation_signals'],
      settings: ['settings_page'],
    };
    return (keysByModule[activeModule] ?? []).some((k) => removedSet.has(k));
  }, [activeModule, removedSet]);

  const stockAttached = activeModule === 'market' && Boolean(contextSnapshot.stockName) && !removedSet.has('stock');
  const rangeAttached = activeModule === 'market' && Boolean(contextSnapshot.selectedRange) && !removedSet.has('range');
  const stratAttached = activeModule === 'strategy' && Boolean(contextSnapshot.activeStrategyName) && !removedSet.has('strategy');

  const quickChips = useMemo<QuickPromptChip[]>(() => {
    const stockLabel = stockAttached ? contextSnapshot.stockName : '当前标的';
    if (activeModule === 'market') {
      if (rangeAttached && contextSnapshot.selectedRange) {
        const { startDate, endDate, barsCount } = contextSnapshot.selectedRange;
        return [
          {
            label: `解释这 ${barsCount} 日走势`,
            prompt: `结合公告、估值与量价，帮我解释 ${stockLabel} 在 ${startDate} 到 ${endDate} 这 ${barsCount} 个交易日的走势原因。`,
          },
          {
            label: '核对这段是否箱体整理',
            prompt: `请核对 ${stockLabel} 在 ${startDate} 到 ${endDate} 区间是否符合低位箱体整理特征，并标出支撑位和压力位。`,
          },
        ];
      }
      return [
        {
          label: '分析箱体与突破位',
          prompt: `帮我分析 ${stockLabel} 当前日线的箱体区间、量能变化和关键支撑压力位，必要时直接在盘面帮我画出来。`,
        },
        {
          label: '查近期公告催化',
          prompt: `帮我查看 ${stockLabel} 近期重要公告与估值分位，指出最值得关注的变化和风险。`,
        },
      ];
    }
    if (activeModule === 'strategy') {
      const stratName = stratAttached ? `「${contextSnapshot.activeStrategyName}」` : '当前策略';
      return [
        {
          label: '解读策略回测短板',
          prompt: `请基于真实日 K 回测结果，解读 ${stratName} 的核心短板和胜率/回撤瓶颈。`,
        },
        {
          label: '帮我微调筛选条件',
          prompt: `我想把 ${stratName} 的筛选条件调整得更稳健一些，请结合当前参数给出具体白话修改建议。`,
        },
      ];
    }
    if (activeModule === 'simulation') {
      return [
        {
          label: '复盘持仓与风控',
          prompt: '帮我复盘当前模拟盘持仓的盈亏与止损距离，提醒最需要留意的风险点。',
        },
        {
          label: '核对最新策略信号',
          prompt: '帮我核对今天最新的策略信号，哪些值得优先跟进？',
        },
      ];
    }
    if (activeModule === 'settings') {
      return [
        {
          label: '检查数据源状态',
          prompt: '帮我检查当前鲸盘连接的行情与问财数据源状态是否正常。',
        },
      ];
    }
    const wlName = contextSnapshot.activeWatchlistName ? `「${contextSnapshot.activeWatchlistName}」` : '当前自选组';
    return [
      {
        label: '解读今日 AI 精选',
        prompt: '结合今天首页的大盘趋势与 AI 精选，帮我拆解最值得优先核对的 1 件事及风险点。',
      },
      {
        label: `复盘${wlName}异动`,
        prompt: `帮我扫描首页${wlName}里今天表现最突出的标的，对比它们的短期趋势与风险。`,
      },
    ];
  }, [
    activeModule,
    stockAttached,
    rangeAttached,
    stratAttached,
    contextSnapshot.stockName,
    contextSnapshot.selectedRange,
    contextSnapshot.activeStrategyName,
    contextSnapshot.activeWatchlistName,
  ]);

  const handleQuickChipClick = async (chip: QuickPromptChip) => {
    if (typeof sendToHostChat === 'function') {
      const sent = await sendToHostChat(chip.prompt, 'current');
      if (sent) {
        setDismissedTurnKey(null);
        userCollapsedTurnRef.current = null;
        return;
      }
    }
    focusChatWithTemplate(chip.prompt);
    showToast('已填入底部输入框，按回车发送给 DeepSeek');
  };

  const handleCollapse = () => {
    if (hostFeed?.turnKey) userCollapsedTurnRef.current = hostFeed.turnKey;
    setExpanded(false);
  };

  const handleExpand = () => {
    userCollapsedTurnRef.current = null;
    stickToBottomRef.current = true;
    setExpanded(true);
  };

  const handleDismiss = () => {
    if (hostFeed?.turnKey) {
      setDismissedTurnKey(hostFeed.turnKey);
      userCollapsedTurnRef.current = hostFeed.turnKey;
    }
    setExpanded(false);
  };

  const showFeedSurface = Boolean(hostFeed && dismissedTurnKey !== hostFeed.turnKey);
  const summaryPreview = useMemo(() => {
    if (!hostFeed) return '';
    if (hostFeed.running) return hostFeed.liveStatusText;
    if (hostFeed.errorText) return `提示：${hostFeed.errorText}`;
    if (hostFeed.assistantText) {
      const firstLine = hostFeed.assistantText
        .split(/\r?\n/)
        .map((l) => l.replace(/^[#>*-\s]+/, '').trim())
        .find((l) => l.length > 0);
      if (firstLine) return firstLine;
    }
    return hostFeed.liveStatusText;
  }, [hostFeed]);

  return (
    <div
      data-testid="whaledesk-copilot-dock"
      className="relative z-20 max-h-[55%] overflow-y-auto shrink-0 border-t border-(--wd-border) bg-(--wd-panel)/95 px-3 pt-1.5 pb-1.5 backdrop-blur-sm"
    >
      <div className="mx-auto flex w-full max-w-[780px] flex-col gap-1.5">
        {/* 1. 实时状态条 / 流式回复浮卡（按需出现，不打断看盘） */}
        {showFeedSurface && hostFeed && (
          expanded ? (
            <section
              aria-label="DeepSeek 盘面副驾回复"
              className="wd-enter-pop flex flex-col overflow-hidden rounded-xl border border-(--wd-border-strong) bg-(--wd-panel) shadow-lg"
            >
              {/* 浮卡顶栏 */}
              <div className="flex items-center justify-between gap-2 border-b border-(--wd-border) bg-(--wd-recess)/75 px-3 py-1.5">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {hostFeed.running ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-(--wd-accent)" />
                  ) : hostFeed.errorText ? (
                    <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5 shrink-0 text-(--wd-accent)" />
                  )}
                  <span className="truncate text-xs font-medium text-(--wd-ink)" title={hostFeed.userText || hostFeed.liveStatusText}>
                    {hostFeed.userText || hostFeed.liveStatusText}
                  </span>
                  {hostFeed.running && (
                    <span className="max-w-[36%] truncate rounded-full bg-(--wd-accent)/15 px-1.5 py-0.5 text-[10px] font-medium text-(--wd-accent)">
                      {hostFeed.liveStatusText}
                    </span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {onSwitchToHostChat && (
                    <button
                      type="button"
                      onClick={onSwitchToHostChat}
                      className="wd-pressable inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] text-(--wd-muted) hover:bg-(--wd-hover) hover:text-(--wd-ink)"
                      title="切到 DeepSeek 完整对话页"
                    >
                      <MessageSquare className="h-3 w-3" />
                      <span>完整对话</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={handleCollapse}
                    className="wd-pressable inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-(--wd-muted) hover:bg-(--wd-hover) hover:text-(--wd-ink)"
                    title="收起为摘要条 (Esc)"
                  >
                    <ChevronDown className="h-3.5 w-3.5" />
                    <span>收起</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleDismiss}
                    className="wd-pressable rounded-md p-0.5 text-(--wd-muted) hover:bg-(--wd-hover) hover:text-(--wd-ink)"
                    title="隐藏本轮回复"
                    aria-label="隐藏本轮回复"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* 工具调用实时回执条 */}
              {hostFeed.tools.length > 0 && (
                <div className="flex max-h-[14vh] flex-wrap items-center gap-1.5 overflow-y-auto border-b border-(--wd-border) bg-(--wd-canvas)/45 px-3 py-1.5">
                  {hostFeed.tools.map((tool) => (
                    <span
                      key={tool.callId}
                      className={`inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] ${
                        tool.status === 'error'
                          ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                          : tool.status === 'running'
                            ? 'border-(--wd-accent)/40 bg-(--wd-accent)/10 text-(--wd-accent)'
                            : 'border-(--wd-border-strong) bg-(--wd-panel) text-(--wd-body)'
                      }`}
                    >
                      {tool.status === 'running' ? (
                        <Loader2 className="h-2.5 w-2.5 shrink-0 animate-spin" />
                      ) : tool.status === 'error' ? (
                        <AlertCircle className="h-2.5 w-2.5 shrink-0 text-rose-400" />
                      ) : (
                        <CheckCircle2 className="h-2.5 w-2.5 shrink-0 text-emerald-400" />
                      )}
                      <span className="truncate">{tool.label}</span>
                      {tool.summary && (
                        <span className="truncate text-(--wd-muted)">· {tool.summary}</span>
                      )}
                    </span>
                  ))}
                </div>
              )}

              {/* 流式正文区 */}
              <div
                ref={bodyScrollRef}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
                }}
                className="max-h-[34vh] min-h-[56px] overflow-y-auto px-3.5 py-2.5"
              >
                {hostFeed.errorText && (
                  <div className="mb-2 flex items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-xs text-rose-300">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    <span>{hostFeed.errorText}</span>
                  </div>
                )}

                {hostFeed.assistantText ? (
                  <LightweightReplyBody text={hostFeed.assistantText} />
                ) : hostFeed.running ? (
                  <div className="flex items-center gap-2 py-1 text-xs text-(--wd-muted)">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-(--wd-accent)" />
                    <span>{hostFeed.liveStatusText}</span>
                  </div>
                ) : (
                  <div className="py-1 text-xs text-(--wd-muted)">
                    {hostFeed.liveStatusText}
                  </div>
                )}
              </div>
            </section>
          ) : (
            /* 折叠摘要条 / 实时状态条（34px，不遮挡 K 线） */
            <div className="flex items-center justify-between gap-2 rounded-lg border border-(--wd-border-strong) bg-(--wd-recess)/85 px-2.5 py-1 text-xs">
              <button
                type="button"
                onClick={handleExpand}
                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                title="点击展开本轮 DeepSeek 回复"
              >
                {hostFeed.running ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-(--wd-accent)" />
                ) : hostFeed.errorText ? (
                  <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5 shrink-0 text-(--wd-accent)" />
                )}
                <span className="truncate font-medium text-(--wd-ink)">{summaryPreview}</span>
                {!hostFeed.running && hostFeed.tools.length > 0 && (
                  <span className="hidden shrink-0 rounded-full bg-(--wd-panel) px-1.5 py-0.5 text-[10px] text-(--wd-muted) sm:inline">
                    {hostFeed.tools.length} 项盘面联动
                  </span>
                )}
              </button>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  onClick={handleExpand}
                  className="wd-pressable inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-(--wd-accent) hover:bg-(--wd-hover)"
                >
                  <ChevronUp className="h-3.5 w-3.5" />
                  <span>展开</span>
                </button>
                {onSwitchToHostChat && (
                  <button
                    type="button"
                    onClick={onSwitchToHostChat}
                    className="wd-pressable rounded px-1.5 py-0.5 text-[11px] text-(--wd-muted) hover:bg-(--wd-hover) hover:text-(--wd-ink)"
                  >
                    对话页
                  </button>
                )}
                {!hostFeed.running && (
                  <button
                    type="button"
                    onClick={handleDismiss}
                    className="wd-pressable rounded p-0.5 text-(--wd-muted) hover:bg-(--wd-hover) hover:text-(--wd-ink)"
                    aria-label="隐藏摘要条"
                    title="隐藏摘要条"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>
          )
        )}

        {/* 2. 紧贴底部输入框上沿：读屏上下文胶囊 + 动态快捷问 */}
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px]">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5" title="以下盘面焦点已自动同步给底部 DeepSeek 输入框">
            <span className="inline-flex items-center gap-1 text-(--wd-muted)">
              <Eye className="h-3 w-3 shrink-0" />
              <span className="hidden sm:inline">读屏</span>
            </span>

            {pageContextChips.map((chip) => (
              <span
                key={chip.key}
                className={`inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 ${
                  chip.accent
                    ? 'border-(--wd-accent)/40 bg-(--wd-accent)/10 text-(--wd-accent)'
                    : 'border-(--wd-border-strong) bg-(--wd-recess) text-(--wd-ink)'
                }`}
              >
                <span className="truncate" title={chip.label}>{chip.label}</span>
                {chip.sub && <span className={chip.accent ? 'truncate' : 'truncate text-(--wd-muted)'}>· {chip.sub}</span>}
                <button
                  type="button"
                  onClick={() => removeContextKey(chip.key)}
                  title={`移出「${chip.label}」读屏`}
                  aria-label={`移出「${chip.label}」读屏`}
                  className={chip.accent ? 'hover:opacity-80' : 'text-(--wd-muted) hover:text-(--wd-ink)'}
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </span>
            ))}

            {hasRemovedOnCurrentPage && (
              <button
                type="button"
                onClick={restoreAllContextKeys}
                className="inline-flex items-center gap-0.5 text-(--wd-accent) hover:underline"
              >
                <RotateCcw className="h-2.5 w-2.5" />
                <span>恢复</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {quickChips.map((chip) => (
              <button
                key={chip.label}
                type="button"
                onClick={() => handleQuickChipClick(chip)}
                className="wd-pressable rounded-full border border-(--wd-border) bg-(--wd-recess)/70 px-2 py-0.5 text-[11px] text-(--wd-body) hover:border-(--wd-border-strong) hover:bg-(--wd-hover) hover:text-(--wd-ink)"
              >
                {chip.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};
