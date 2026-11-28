/**
 * 鲸盘（WhaleDesk）DeepSeek Harness 对话流原生内联工具卡片（tool.call.toolview）
 * - 完全使用 DeepSeek 官方 --dsw-alias-* 主题变量，100% 原生融于对话流，自动随宿主深浅色切换
 * - 零外部 CSS 注入，不污染宿主样式
 * - 支持在聊天流内直接查看行情/箱体/回测摘要、一键跳转原生「鲸盘」视图 Tab、以及就地确认/取消写入提案
 */
import React, { useMemo, useState } from 'react';
import type { PendingProposal } from '../types';
import { describeBriefingSnapshot, type BriefingSnapshot, type DailyBriefingRecord } from '../data/dailyBriefingTypes';
import type { DirectHarnessAction } from '../harness/agentEngine';

/** 兼容 DeepSeek RunningToolCall 与 ToolResultNode 的最小结构 */
interface ToolBlockLike {
  kind?: string;
  name?: string;
  argsRaw?: string;
  call?: { name?: string; argsRaw?: string } | null;
  content?: readonly { type?: string; text?: string }[];
  isError?: boolean;
}

export interface WhaleToolViewProps {
  callId: string;
  toolName: string;
  block: ToolBlockLike;
  onOpenWhaleDesk: (action?: DirectHarnessAction) => void;
  onConfirmProposal: (proposal: PendingProposal) => void;
}

function parseBlockJson(block: ToolBlockLike): {
  isSettled: boolean;
  isError: boolean;
  args: Record<string, unknown>;
  result: Record<string, unknown> | null;
  rawText: string;
} {
  const isSettled = block?.kind === 'tool-result';
  const rawArgs = isSettled ? block.call?.argsRaw : block?.argsRaw;
  let args: Record<string, unknown> = {};
  if (typeof rawArgs === 'string' && rawArgs.trim()) {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>;
    } catch {
      // ignore streaming partial JSON
    }
  }

  let rawText = '';
  let result: Record<string, unknown> | null = null;
  if (isSettled && Array.isArray(block.content)) {
    rawText = block.content
      .filter((c) => c?.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
      .trim();
    if (rawText) {
      try {
        const parsed = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object') result = parsed as Record<string, unknown>;
      } catch {
        // non-JSON text fallback
      }
    }
  }
  return {
    isSettled,
    isError: Boolean(block?.isError),
    args,
    result,
    rawText,
  };
}

const cardStyle: React.CSSProperties = {
  margin: '4px 0',
  padding: '8px 12px',
  borderRadius: '8px',
  border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.22))',
  background: 'var(--dsw-alias-bg-base, transparent)',
  color: 'var(--dsw-alias-label-primary, inherit)',
  fontSize: '12.5px',
  lineHeight: '1.5',
  fontFamily: 'inherit',
};

const pillBtnStyle: React.CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: '4px',
  padding: '3px 9px',
  borderRadius: '6px',
  border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.3))',
  background: 'transparent',
  color: '#0284c7',
  fontSize: '11.5px',
  fontWeight: 600,
  cursor: 'pointer',
  fontFamily: 'inherit',
};

const mutedText: React.CSSProperties = {
  color: 'var(--dsw-alias-label-tertiary, #64748b)',
  fontSize: '11.5px',
};

const WhaleMiniBadge: React.FC<{ label: string; accent?: string }> = ({ label, accent = '#0284c7' }) => (
  <span
    style={{
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      padding: '1px 7px',
      borderRadius: '999px',
      background: `${accent}1a`,
      color: accent,
      fontSize: '11px',
      fontWeight: 600,
    }}
  >
    鲸盘 · {label}
  </span>
);

/** 已在当前会话被用户就地处理过的提案状态表（防止切 Tab 重渲染回退按钮） */
const resolvedProposals = new Map<string, 'confirmed' | 'cancelled'>();

export const WhaleDeskInlineToolCard: React.FC<WhaleToolViewProps> = ({
  callId,
  toolName,
  block,
  onOpenWhaleDesk,
  onConfirmProposal,
}) => {
  const { isSettled, isError, args, result } = useMemo(() => parseBlockJson(block), [block]);
  const [decision, setDecision] = useState<'pending' | 'confirmed' | 'cancelled'>(
    () => resolvedProposals.get(callId) ?? 'pending',
  );

  // 运行中态
  if (!isSettled) {
    const labelMap: Record<string, string> = {
      whaledesk_daily_briefing: args.action === 'save' ? '正在保存 DeepSeek 每日精选…' : '正在读取真实盘面素材…',
      whaledesk_get_screen_context: '正在读取鲸盘当前盘面上下文…',
      whaledesk_query_stock: `正在查询 A 股行情与箱体：${String(args.query ?? '')}…`,
      whaledesk_control_view: '正在联动鲸盘盘面视图…',
      whaledesk_screen_and_backtest: '正在获取日 K 并按交易日回测…',
      whaledesk_propose_mutation: '正在生成安全写入确认提案…',
    };
    return (
      <div style={{ ...cardStyle, display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 12px' }}>
        <WhaleMiniBadge label="执行中" />
        <span style={mutedText}>{labelMap[toolName] ?? '正在调用鲸盘工具…'}</span>
      </div>
    );
  }

  // 错误态
  if (isError || (result && result.ok === false)) {
    const errMsg = String(result?.error ?? result?.message ?? '工具调用未成功');
    return (
      <div style={{ ...cardStyle, borderColor: 'rgba(244,63,94,0.4)' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
          <WhaleMiniBadge label="提示" accent="#e11d48" />
          <span style={{ color: '#e11d48', fontSize: '12px' }}>{errMsg}</span>
        </div>
      </div>
    );
  }

  // 1. 读屏上下文极简行
  if (toolName === 'whaledesk_daily_briefing' && result?.ok) {
    const snapshot = result.snapshot as BriefingSnapshot | undefined;
    const briefing = result.briefing as DailyBriefingRecord | undefined;
    return <div style={cardStyle}>
      {snapshot && <p>已读取真实盘面素材{snapshot.dataDate && `（数据日 ${snapshot.dataDate}）`}：{describeBriefingSnapshot(snapshot)}</p>}
      {briefing && <>
        <WhaleMiniBadge label="DeepSeek 每日精选" />
        <ol>{briefing.items.map(item => <li key={item.priority}>
          {item.urgent && <strong style={{ color: 'var(--dsw-alias-label-primary)' }}>【强提醒】</strong>}
          {item.category} · {item.title}
        </li>)}</ol>
      </>}
      <button type="button" style={pillBtnStyle} onClick={() => onOpenWhaleDesk({ type: 'switch_module', module: 'home' })}>在鲸盘首页查看 →</button>
    </div>;
  }
  if (toolName === 'whaledesk_get_screen_context') {
    const st = result?.stock as { code?: string; name?: string; period?: string } | null | undefined;
    const strat = result?.activeStrategy as { name?: string } | null | undefined;
    return (
      <div style={{ ...cardStyle, display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', padding: '7px 12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <WhaleMiniBadge label="读屏同步" />
          <span style={mutedText}>
            {result?.connected
              ? `当前盘面：${st ? `${st.name}(${st.code}) · ${st.period}` : '未挂载标的'}${strat ? ` ｜ 策略：${strat.name}` : ''}`
              : '鲸盘工作台待命（可点击右侧进入）'}
          </span>
        </div>
        <button type="button" style={pillBtnStyle} onClick={() => onOpenWhaleDesk()}>
          打开鲸盘视图 →
        </button>
      </div>
    );
  }

  // 2. 个股行情与箱体卡片
  if (toolName === 'whaledesk_query_stock' && result?.found) {
    const code = String(result.code ?? '');
    const name = String(result.name ?? '');
    const date = String(result.latestTradeDate || '--');
    if (result.source !== 'tencent') return <div style={cardStyle}>{name} {code} · 暂无可核实的行情</div>;
    const sourceLabel = `${result.cached === true ? '腾讯缓存' : '腾讯'} · ${date}`;
    const industry = String(result.industry ?? '');
    const suspended = Boolean(result.isSuspendedToday);
    const quote = (result.quote ?? {}) as { latestPrice?: number | null; changePct?: number | null; drawdownFrom2YHighPct?: number | null };
    const box = result.box as { lookbackDays?: number; upperPrice?: number; lowerPrice?: number; amplitudePct?: number; isBreakoutToday?: boolean } | null | undefined;
    const chg = typeof quote.changePct === 'number' ? quote.changePct : null;
    const chgColor = chg === null ? '#64748b' : chg >= 0 ? '#e11d48' : '#059669';

    return (
      <div style={cardStyle}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <WhaleMiniBadge label="个股速览" />
            <strong style={{ fontSize: '13.5px' }}>{name}</strong>
            <span style={{ ...mutedText, fontFamily: 'monospace' }}>{code}</span>
            <span style={mutedText}>{industry}</span>
            <span style={mutedText}>{sourceLabel}</span>
            {suspended && (
              <span style={{ padding: '1px 6px', borderRadius: '4px', background: 'rgba(245,158,11,0.16)', color: '#d97706', fontSize: '11px' }}>
                当日停牌
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', fontVariantNumeric: 'tabular-nums' }}>
            <strong style={{ fontSize: '14px', color: chgColor }}>
              {quote.latestPrice !== null && quote.latestPrice !== undefined ? `¥${quote.latestPrice}` : '--'}
            </strong>
            <span style={{ fontSize: '12px', fontWeight: 600, color: chgColor }}>
              {chg !== null ? `${chg >= 0 ? '+' : ''}${chg}%` : '--'}
            </span>
          </div>
        </div>
        {box && !suspended && (
          <div style={{ marginTop: '6px', display: 'flex', flexWrap: 'wrap', gap: '12px', ...mutedText, fontVariantNumeric: 'tabular-nums' }}>
            <span>{box.lookbackDays ?? 50}日箱体：¥{box.lowerPrice} ~ ¥{box.upperPrice}</span>
            <span>振幅：{box.amplitudePct}%</span>
            {quote.drawdownFrom2YHighPct !== null && quote.drawdownFrom2YHighPct !== undefined && (
              <span>距2年高点：-{quote.drawdownFrom2YHighPct}%</span>
            )}
            {box.isBreakoutToday && <strong style={{ color: '#e11d48' }}>今日收盘已突破上沿</strong>}
          </div>
        )}
        <div style={{ marginTop: '8px', display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
          {!suspended && (
            <button
              type="button"
              style={pillBtnStyle}
              onClick={() => onOpenWhaleDesk({ type: 'draw_box', stockCode: code, lookbackDays: box?.lookbackDays ?? 50 })}
            >
              在鲸盘画箱体看盘 →
            </button>
          )}
          <button
            type="button"
            style={{ ...pillBtnStyle, background: 'transparent' }}
            onClick={() => onOpenWhaleDesk({ type: 'open_stock', stockCode: code, period: 'day' })}
          >
            打开 K 线
          </button>
        </div>
      </div>
    );
  }

  // 3. 看图/画箱体/高亮公告操盘回执卡片
  if (toolName === 'whaledesk_control_view') {
    const executed = String(result?.executed ?? '已同步操作至鲸盘工作台');
    return (
      <div style={{ ...cardStyle, display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px', padding: '8px 12px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <WhaleMiniBadge label="盘面已联动" accent="#059669" />
          <span>{executed}</span>
        </div>
        <button type="button" style={pillBtnStyle} onClick={() => onOpenWhaleDesk()}>
          切到「鲸盘」视图查看 →
        </button>
      </div>
    );
  }

  // 4. 选股与组合回测卡片
  if (toolName === 'whaledesk_screen_and_backtest' && result?.ok) {
    const strat = (result.strategy ?? {}) as { id?: string; name?: string; version?: number };
    const coverage=(result.coverage??[]) as {code:string;availableDays:number;missing:string[]}[];
    const bt = result.backtest as {
      marketData?:{fees:boolean;omittedFilters?:string[]};
      rangeLabel?: string;
      totalTrades?: number;
      winRatePct?: number;
      cumulativeReturnPct?: number;
      excessReturnPct?: number;
      maxDrawdownPct?: number;
    } | null | undefined;

    return (
      <div style={cardStyle}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <WhaleMiniBadge label="真实日 K 回测" />
            <strong>{strat.name ?? '白话策略'}</strong>
            <span style={mutedText}>v{strat.version ?? 1} · 回测 {coverage.length} 只</span>
          </div>
          {strat.id && (
            <button
              type="button"
              style={pillBtnStyle}
              onClick={() => onOpenWhaleDesk({ type: 'open_strategy', strategyId: strat.id!, subTab: bt ? 'backtest' : 'screen' })}
            >
              打开策略回测页 →
            </button>
          )}
        </div>
        <div style={mutedText}>腾讯行情 · 不复权 · 次一交易日开盘执行 {coverage.map(v=>v.code+'：'+v.availableDays+' 日，缺 '+v.missing.length+' 日').join('；')}</div>
        {bt?.marketData && <div style={mutedText}>{bt.marketData.fees?'已计费用':'未计费用'}{bt.marketData.omittedFilters?.length?' · 未参与：'+bt.marketData.omittedFilters.join('、'):''}</div>}
        {bt && (
          <div style={{ marginTop: '8px', display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '8px', fontVariantNumeric: 'tabular-nums' }}>
            <div>
              <div style={mutedText}>平仓笔数</div>
              <strong>{bt.totalTrades ?? 0} 笔</strong>
            </div>
            <div>
              <div style={mutedText}>胜率</div>
              <strong>{bt.winRatePct ?? 0}%</strong>
            </div>
            <div>
              <div style={mutedText}>累计收益</div>
              <strong style={{ color: (bt.cumulativeReturnPct ?? 0) >= 0 ? '#e11d48' : '#059669' }}>
                {(bt.cumulativeReturnPct ?? 0) >= 0 ? '+' : ''}{bt.cumulativeReturnPct ?? 0}%
              </strong>
            </div>
            <div>
              <div style={mutedText}>最大回撤</div>
              <strong style={{ color: '#d97706' }}>-{bt.maxDrawdownPct ?? 0}%</strong>
            </div>
          </div>
        )}
      </div>
    );
  }

  // 5. 待确认写入提案卡片（支持在对话流中直接确认写入！）
  if (toolName === 'whaledesk_propose_mutation' && result?.ok && result.proposal) {
    const proposal = result.proposal as PendingProposal;
    return (
      <div style={{ ...cardStyle, borderColor: 'rgba(245,158,11,0.55)', background: 'rgba(245,158,11,0.06)' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
          <WhaleMiniBadge label="待确认写入" accent="#d97706" />
          <span style={mutedText}>改数据先预览确认</span>
        </div>
        <div style={{ marginTop: '6px', fontWeight: 600 }}>{proposal.title}</div>
        <div style={{ marginTop: '2px', ...mutedText }}>{proposal.description}</div>
        {Array.isArray(proposal.diffLines) && proposal.diffLines.length > 0 && (
          <ul style={{ margin: '6px 0 0', paddingLeft: '16px', fontSize: '12px' }}>
            {proposal.diffLines.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        )}
        <div style={{ marginTop: '10px', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '8px' }}>
          {decision === 'pending' ? (
            <>
              <button
                type="button"
                onClick={() => {
                  resolvedProposals.set(callId, 'cancelled');
                  setDecision('cancelled');
                }}
                style={{
                  padding: '4px 10px',
                  borderRadius: '8px',
                  border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.4))',
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-secondary, inherit)',
                  fontSize: '11.5px',
                  cursor: 'pointer',
                  fontFamily: 'inherit',
                }}
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => {
                  resolvedProposals.set(callId, 'confirmed');
                  setDecision('confirmed');
                  onConfirmProposal(proposal);
                }}
                style={{
                  padding: '4px 12px',
                  borderRadius: '8px',
                  border: 'none',
                  background: '#f59e0b',
                  color: '#0f172a',
                  fontSize: '11.5px',
                  fontWeight: 700,
                  cursor: 'pointer',
                  fontFamily: 'inherit',
                }}
              >
                确认写入并生效
              </button>
            </>
          ) : decision === 'confirmed' ? (
            <span style={{ color: '#059669', fontSize: '12px', fontWeight: 600 }}>✓ 已确认写入鲸盘</span>
          ) : (
            <span style={mutedText}>已取消本次操作</span>
          )}
        </div>
      </div>
    );
  }

  // 6. 日 K 图上研究读取/保存卡片
  if (toolName === 'whaledesk_chart_research' && result && !result.error) {
    const study = (result.study ?? result) as {
      id?: string;
      code?: string;
      name?: string;
      adj?: string;
      start?: string;
      end?: string;
      count?: number;
      strategy?: string;
      checks?: { key: string; name: string; pass: boolean | null }[];
      formula?: { upper?: number | null; volumeRatio?: number | null };
      answer?: string;
    };
    const actionLabel = args.action === 'save' ? '图上研究已回填' : '已读取图上研究';
    const upperText = typeof study.formula?.upper === 'number' ? `${study.formula.upper.toFixed(2)} 元` : '—';
    const volText = typeof study.formula?.volumeRatio === 'number' ? `${study.formula.volumeRatio.toFixed(4)} 倍` : '—';
    return (
      <div style={cardStyle}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <WhaleMiniBadge label={actionLabel} accent={args.action === 'save' ? '#059669' : '#0284c7'} />
            <strong>{study.name ?? study.code ?? '个股日K'}</strong>
            {study.code && <span style={mutedText}>{study.code}</span>}
            {study.start && study.end && (
              <span style={mutedText}>{study.start} ～ {study.end}{study.count ? ` (${study.count}根)` : ''}</span>
            )}
          </div>
          {study.code && (
            <button
              type="button"
              style={pillBtnStyle}
              onClick={() => onOpenWhaleDesk({ type: 'open_stock', stockCode: study.code!, period: 'day' })}
            >
              回到日 K 图 →
            </button>
          )}
        </div>
        <div style={{ marginTop: '6px', ...mutedText, fontVariantNumeric: 'tabular-nums' }}>
          {study.adj === 'none' ? '不复权' : '前复权'} · 突破参考价 {upperText} · 量比 {volText}
        </div>
        {Array.isArray(study.checks) && study.checks.length > 0 && (
          <div style={{ marginTop: '6px', display: 'flex', flexWrap: 'wrap', gap: '6px', fontSize: '11.5px' }}>
            {study.checks.map((c) => (
              <span
                key={c.key}
                style={{
                  padding: '1px 6px',
                  borderRadius: '4px',
                  border: '1px solid var(--dsw-alias-border-l2, rgba(148,163,184,0.28))',
                  color: c.pass === true ? '#059669' : c.pass === false ? '#e11d48' : 'var(--dsw-alias-label-secondary, #64748b)',
                }}
              >
                {c.pass === null ? '？' : c.pass ? '✓' : '×'} {c.name}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }

  // 7. 东方财富按日估值与腾讯收盘核验卡片
  if (toolName === 'whaledesk_valuation' && result && !result.error) {
    const code = String(result.code ?? args.code ?? '');
    const rec = result.record as {
      date?: string;
      sector?: string | null;
      peTtm?: number | null;
      pbMrq?: number | null;
      psTtm?: number | null;
      close?: number | null;
    } | null | undefined;
    const verification = (result.verification as { status?: string } | undefined)?.status ?? 'unavailable';
    const verifyLabels: Record<string, { text: string; color: string }> = {
      match: { text: '与腾讯收盘一致', color: '#059669' },
      mismatch: { text: '与腾讯收盘不同', color: '#e11d48' },
      'no-traded-bar': { text: '腾讯当日无成交日K', color: '#d97706' },
      'outside-coverage': { text: '超出腾讯核验窗口', color: '#64748b' },
      unavailable: { text: '未取得腾讯核验', color: '#64748b' },
    };
    const vInfo = verifyLabels[verification] ?? verifyLabels.unavailable;
    const fmt = (n: number | null | undefined) => (typeof n === 'number' && Number.isFinite(n) ? n.toFixed(2) : '—');
    return (
      <div style={cardStyle}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <WhaleMiniBadge label="东方财富估值" />
            <strong>{code || '个股估值'}</strong>
            {rec?.date && <span style={mutedText}>{rec.date}</span>}
            {rec?.sector && <span style={mutedText}>· {rec.sector}</span>}
          </div>
          {code && (
            <button
              type="button"
              style={pillBtnStyle}
              onClick={() => onOpenWhaleDesk({ type: 'open_stock', stockCode: code })}
            >
              在鲸盘查看 →
            </button>
          )}
        </div>
        {rec ? (
          <div style={{ marginTop: '6px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px', fontVariantNumeric: 'tabular-nums' }}>
            <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
              <span>PE(TTM) <strong>{fmt(rec.peTtm)}</strong></span>
              <span>PB(MRQ) <strong>{fmt(rec.pbMrq)}</strong></span>
              <span>PS(TTM) <strong>{fmt(rec.psTtm)}</strong></span>
              <span>收盘 <strong>{fmt(rec.close)}</strong></span>
            </div>
            <span style={{ fontSize: '11px', fontWeight: 600, color: vInfo.color }}>{vInfo.text}</span>
          </div>
        ) : (
          <div style={{ marginTop: '4px', ...mutedText }}>指定日期暂无估值记录</div>
        )}
      </div>
    );
  }

  // 8. 同花顺官方数据核验卡片（snapshot / daily / calendar / breadth）
  if (toolName === 'whaledesk_hithink' && result && !result.error) {
    const kind = String(result.kind ?? args.kind ?? '');
    const code = result.code ? String(result.code) : '';
    const kindTitles: Record<string, string> = {
      snapshot: '同花顺快照',
      daily: '同花顺未复权日K',
      calendar: '同花顺交易日历',
      breadth: '同花顺涨停统计',
    };
    return (
      <div style={cardStyle}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <WhaleMiniBadge label={kindTitles[kind] ?? '同花顺官方数据'} accent="#059669" />
            {code && <strong>{code}</strong>}
            {typeof result.date === 'string' && <span style={mutedText}>{result.date}</span>}
          </div>
          {code && (
            <button
              type="button"
              style={pillBtnStyle}
              onClick={() => onOpenWhaleDesk({ type: 'open_stock', stockCode: code })}
            >
              打开盘面 →
            </button>
          )}
        </div>
        <div style={{ marginTop: '6px', display: 'flex', flexWrap: 'wrap', gap: '12px', fontVariantNumeric: 'tabular-nums' }}>
          {kind === 'snapshot' && (
            <>
              <span>现价 <strong>{typeof result.price === 'number' ? result.price.toFixed(2) : '—'}</strong></span>
              <span>昨收 <strong>{typeof result.previousClose === 'number' ? result.previousClose.toFixed(2) : '—'}</strong></span>
            </>
          )}
          {kind === 'daily' && (
            <span>
              返回有效日 K <strong>{Array.isArray(result.bars) ? result.bars.length : 0}</strong> 根（不复权）
            </span>
          )}
          {kind === 'calendar' && (
            <span>
              区间交易日 <strong>{Array.isArray(result.days) ? result.days.length : 0}</strong> 天
            </span>
          )}
          {kind === 'breadth' && (
            <>
              <span>涨停 <strong style={{ color: '#e11d48' }}>{String(result.limitUp ?? '—')}</strong></span>
              <span>炸板 <strong>{String(result.opened ?? '—')}</strong></span>
              {typeof result.sealRatio === 'number' && <span>封板率 <strong>{(result.sealRatio * 100).toFixed(1)}%</strong></span>}
            </>
          )}
        </div>
      </div>
    );
  }

  return (
    <div style={{ ...cardStyle, display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '7px 12px' }}>
      <WhaleMiniBadge label={toolName.replace('whaledesk_', '')} />
      <button type="button" style={pillBtnStyle} onClick={() => onOpenWhaleDesk()}>
        打开鲸盘 →
      </button>
    </div>
  );
};
