import React, { useEffect, useRef } from 'react';
import {
  ArrowUpRight,
  Check,
  Eye,
  LocateFixed,
  MessageSquarePlus,
  RotateCcw,
  Send,
  ShieldAlert,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import { useWorkbench } from '../store/useWorkbenchStore';

/** 轻量化 Markdown 渲染 */
function renderRichMarkdown(text: string): React.ReactNode {
  return text.split('\n').map((line, lineIdx) => {
    const isQuote = line.startsWith('> ');
    const isH3 = line.startsWith('### ');
    const isBullet = line.startsWith('- ');
    const cleanLine = isQuote
      ? line.slice(2)
      : isH3
        ? line.slice(4)
        : isBullet
          ? line.slice(2)
          : line;

    const parts = cleanLine.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
    const nodes = parts.map((part, idx) => {
      if (part.startsWith('**') && part.endsWith('**')) {
        return (
          <strong key={idx} className="font-semibold text-slate-100">
            {part.slice(2, -2)}
          </strong>
        );
      }
      if (part.startsWith('`') && part.endsWith('`')) {
        return (
          <code key={idx} className="rounded bg-(--wd-recess) px-1 py-0.5 font-mono text-[11px] text-slate-200">
            {part.slice(1, -1)}
          </code>
        );
      }
      return <React.Fragment key={idx}>{part}</React.Fragment>;
    });

    if (isQuote) {
      return (
        <div
          key={lineIdx}
          className="my-1 border-l-2 border-(--wd-outline) py-0.5 pl-2.5 text-xs leading-relaxed text-slate-300"
        >
          {nodes}
        </div>
      );
    }
    if (isH3) {
      return (
        <div key={lineIdx} className="mt-1.5 mb-0.5 text-xs font-semibold text-slate-100">
          {nodes}
        </div>
      );
    }
    if (isBullet) {
      return (
        <div key={lineIdx} className="flex items-start gap-1.5 leading-relaxed">
          <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-slate-400" />
          <span>{nodes}</span>
        </div>
      );
    }
    return (
      <div key={lineIdx} className={line === '' ? 'h-1.5' : 'leading-relaxed'}>
        {nodes}
      </div>
    );
  });
}

const PERIOD_LABELS: Record<string, string> = {
  intraday: '分时',
  day: '日K',
  week: '周K',
  month: '月K',
  '60m': '60分K',
};

/** 极简轻量 AI 协作侧栏（去渐变发光、去多余副标题、轻细边框） */
export const DeepSeekSidebar: React.FC = () => {
  const {
    contextSnapshot,
    removeContextKey,
    restoreAllContextKeys,
    chatMessages,
    clearChatMessages,
    setSidebarOpen,
    chatDraftText,
    setChatDraftText,
    isAgentThinking,
    sendChatMessage,
    confirmProposal,
    cancelProposal,
    executeChatAnchor,
    isHarnessEmbedded,
    sendToHostChat,
    settings,
    showToast,
  } = useWorkbench();

  const isLight = settings.theme === 'light';
  const listRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const listEl = listRef.current;
    if (!listEl) return;
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    listEl.scrollTo({ top: listEl.scrollHeight, behavior: reduced ? 'auto' : 'smooth' });
  }, [chatMessages, isAgentThinking]);

  useEffect(() => {
    if (chatDraftText && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [chatDraftText]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!chatDraftText.trim() || isAgentThinking) return;
    const text = chatDraftText;
    setChatDraftText('');
    void sendChatMessage(text);
  };

  const chips: { key: string; label: string }[] = [];
  if (!contextSnapshot.removedContextKeys.includes('stock')) {
    chips.push({
      key: 'stock',
      label: `${contextSnapshot.stockName} ${contextSnapshot.stockCode} · ${PERIOD_LABELS[contextSnapshot.period] ?? contextSnapshot.period}`,
    });
  }
  if (contextSnapshot.selectedRange && !contextSnapshot.removedContextKeys.includes('range')) {
    chips.push({
      key: 'range',
      label: `${contextSnapshot.selectedRange.startDate.slice(5)}~${contextSnapshot.selectedRange.endDate.slice(5)} (${contextSnapshot.selectedRange.barsCount}根)`,
    });
  }
  if (contextSnapshot.activeFilingTitle && !contextSnapshot.removedContextKeys.includes('filing')) {
    const shortTitle =
      contextSnapshot.activeFilingTitle.length > 14
        ? `${contextSnapshot.activeFilingTitle.slice(0, 14)}…`
        : contextSnapshot.activeFilingTitle;
    chips.push({ key: 'filing', label: `公告 ${shortTitle}` });
  }
  if (contextSnapshot.activeStrategyName && !contextSnapshot.removedContextKeys.includes('strategy')) {
    chips.push({ key: 'strategy', label: contextSnapshot.activeStrategyName });
  }

  return (
    <aside className="fixed inset-y-0 right-0 z-40 flex h-full w-[min(86vw,20rem)] shrink-0 flex-col border-l border-slate-800/60 bg-(--wd-canvas) shadow-xl md:static md:z-auto md:w-[clamp(17rem,24vw,22rem)] md:shadow-none">
      {/* 极简顶栏 */}
      <div className="flex h-11 shrink-0 items-center justify-between border-b border-slate-800/60 bg-(--wd-panel) px-4">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
          <Sparkles className="h-3.5 w-3.5 text-slate-300" />
          <span>DeepSeek 协作</span>
          <span className="text-[10px] font-normal text-slate-500">
            {settings.deepseekApiKey ? 'API直连' : '本地快捷指令'}
          </span>
        </div>
        <button
          type="button"
          onClick={clearChatMessages}
          title="新对话"
          className="ml-auto rounded p-1 text-slate-400 hover:bg-slate-800/60 hover:text-slate-200"
        >
          <MessageSquarePlus className="h-3.5 w-3.5" />
        </button>
        <button type="button" title="收起 AI 助手" onClick={() => setSidebarOpen(false)}
          className="ml-1 rounded p-2 text-slate-400 hover:bg-slate-800/60 md:hidden">
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* 读屏上下文轻胶囊 */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-800/50 bg-(--wd-panel) px-4 py-2 text-[11px]">
        <Eye className="h-3 w-3 shrink-0 text-slate-500" />
        {chips.length === 0 ? (
          <span className="text-slate-500">已关闭读屏（纯对话）</span>
        ) : (
          chips.map((c) => (
            <span
              key={c.key}
              className="inline-flex items-center gap-1 rounded-md bg-(--wd-recess) px-1.5 py-0.5 text-slate-300"
            >
              {c.label}
              <button
                type="button"
                onClick={() => removeContextKey(c.key)}
                title="移出上下文"
                className="text-slate-500 hover:text-slate-200"
              >
                <X className="h-2.5 w-2.5" />
              </button>
            </span>
          ))
        )}
        {contextSnapshot.removedContextKeys.length > 0 && (
          <button
            type="button"
            onClick={restoreAllContextKeys}
            className="ml-auto inline-flex items-center gap-0.5 text-[10px] text-cyan-400"
          >
            <RotateCcw className="h-2.5 w-2.5" /> 恢复
          </button>
        )}
      </div>

      {/* 对话流 */}
      <div ref={listRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-4">
        {chatMessages.map((msg) => (
          <div key={msg.id} className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}>
            <div
              className={`min-w-0 max-w-[96%] rounded-lg border border-slate-800/60 px-3 py-2.5 text-[13px] leading-relaxed [overflow-wrap:anywhere] text-slate-300 ${
                msg.role === 'user'
                  ? (isLight ? 'rounded-br-sm bg-white' : 'rounded-br-sm bg-(--wd-recess)')
                  : 'rounded-bl-sm bg-(--wd-panel)'
              }`}
            >
              {msg.executedTools && msg.executedTools.length > 0 && (
                <div className="mb-1.5 flex flex-wrap gap-1">
                  {msg.executedTools.map((tool, i) => (
                    <span
                      key={i}
                      className="inline-flex items-center gap-1 rounded bg-(--wd-recess) px-1.5 py-0.5 text-[10px] text-slate-400"
                    >
                      <Wrench className="h-2.5 w-2.5" />
                      {tool}
                    </span>
                  ))}
                </div>
              )}

              <div>{renderRichMarkdown(msg.content)}</div>

              {msg.anchors && msg.anchors.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {msg.anchors.map((anc, idx) => (
                    <button
                      key={idx}
                      type="button"
                      onClick={() => executeChatAnchor(anc)}
                      className="inline-flex items-center gap-1 rounded-md border border-slate-700/80 px-2 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800/40"
                    >
                      <LocateFixed className="h-3 w-3" />
                      {anc.label}
                    </button>
                  ))}
                </div>
              )}

              {msg.proposal && (
                <div className="mt-2.5 border-t border-slate-800/60 pt-2.5">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-300">
                    <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                    <span>{msg.proposal.title}</span>
                  </div>
                  <ul className="mt-1.5 space-y-1 text-[11px] text-slate-300">
                    {msg.proposal.diffLines.map((d, i) => (
                      <li key={i}>• {d}</li>
                    ))}
                  </ul>
                  <div className="mt-2 flex items-center justify-end gap-2">
                    {msg.proposal.status === 'pending' ? (
                      <>
                        <button
                          type="button"
                          onClick={() => cancelProposal(msg.id)}
                          className="rounded border border-slate-700/80 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-800"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          onClick={() => confirmProposal(msg.id)}
                          className="inline-flex items-center gap-1 rounded bg-amber-500 px-2.5 py-0.5 text-[11px] font-semibold text-slate-950 hover:bg-amber-400"
                        >
                          <Check className="h-3 w-3" /> 确认写入
                        </button>
                      </>
                    ) : msg.proposal.status === 'confirmed' ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-400">
                        <Check className="h-3 w-3" /> 已生效
                      </span>
                    ) : (
                      <span className="text-[11px] text-slate-500">已取消</span>
                    )}
                  </div>
                </div>
              )}

              {msg.quickOptions && msg.quickOptions.length > 0 && (
                <div className="mt-2 flex flex-col gap-1.5">
                  {msg.quickOptions.map((opt, idx) => (
                    <button
                      key={idx}
                      type="button"
                      disabled={isAgentThinking}
                      onClick={() => void sendChatMessage(opt.replyText)}
                      className="rounded-md border border-slate-800/60 bg-(--wd-recess) px-2.5 py-1.5 text-left text-xs text-slate-200 hover:bg-slate-800/40 disabled:opacity-50"
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <span className="mt-1 px-1 text-[10px] tabular-nums text-slate-500">{msg.createdAt}</span>
          </div>
        ))}

        {isAgentThinking && (
          <div className="flex items-center gap-2 px-1 text-xs text-slate-400">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />
            分析中…
          </div>
        )}
      </div>

      {/* 底部输入区 */}
      <form onSubmit={handleSubmit} className="shrink-0 border-t border-slate-800/60 bg-(--wd-panel) p-3">
        <div className="flex items-end gap-2 rounded-lg border border-slate-800/80 bg-(--wd-recess) px-2.5 py-2 focus-within:border-sky-500/70">
          <textarea
            ref={textareaRef}
            rows={2}
            value={chatDraftText}
            onChange={(e) => setChatDraftText(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || (e as unknown as { isComposing?: boolean }).isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                handleSubmit(e);
              }
            }}
            placeholder="画箱体、查公告、或说交易想法…"
            className="min-w-0 max-h-24 flex-1 resize-none bg-transparent text-xs leading-relaxed text-slate-100 placeholder-slate-500 focus:outline-none"
          />
          <button
            type="submit"
            disabled={!chatDraftText.trim() || isAgentThinking}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-(--wd-ink) text-(--wd-panel) hover:opacity-85 disabled:opacity-40"
            title="发送"
          >
            <Send className="h-3.5 w-3.5" />
          </button>
        </div>
        {isHarnessEmbedded && sendToHostChat && (
          <div className="mt-1.5 flex justify-end">
            <button
              type="button"
              disabled={!chatDraftText.trim()}
              onClick={async () => {
                const text = chatDraftText.trim();
                if (!text) return;
                const ok = await sendToHostChat(text);
                if (ok) {
                  setChatDraftText('');
                  showToast('已发送至 DeepSeek 主对话');
                } else {
                  showToast('暂无活跃 DeepSeek 会话，请先开对话或直接在此发送');
                }
              }}
              className="inline-flex items-center gap-0.5 text-[11px] text-cyan-400 hover:text-cyan-300 disabled:opacity-40"
            >
              发往主对话 <ArrowUpRight className="h-3 w-3" />
            </button>
          </div>
        )}
      </form>
    </aside>
  );
};
