import { PulsingValue } from '../utils/useValuePulse';
﻿import { useMemo, useState } from 'react';
import { ALL_INDUSTRIES } from '../data/aSharesData';
import { marketCode } from '../data/quoteFeed';
import { screenRealBoxStocks, type RealBoxScreenSummary } from '../engine/realBoxScreener';
import type { FinancialSnapshot, StockInfo, Strategy, StrategyBlockKey, StrategyPoolPreset, StrategyRules } from '../types';

export const poolNames: Record<StrategyPoolPreset, string> = {
  all_a: '全 A 本地库', quality_a: '全 A 绩优大池', bluechip: '红利蓝筹 60', watchlist: '我的自选池', custom: '自定义池',
};
const examples = [
  '筛出来的股票太少了，切到全A绩优池并适当放宽振幅',
  '加上业绩要求：归母净利正增长且加权 ROE ≥ 8%',
  '先暂停放量确认，只看低位横盘且业绩稳健的蓄势股',
];

const blockNames: Record<StrategyBlockKey, string> = {
  dividend_yield:'股息率 TTM', consensus_growth:'机构一致预期',
  low: '低位回撤', box: '横盘振幅', price: '收盘突破', vol: '放量确认',
  profit_positive: '排除亏损', profit_growth: '归母净利同比', revenue_growth: '营收同比', roe: '加权 ROE',
};
const shapeKeys = ['low', 'box', 'price', 'vol'] as const;
const financeKeys = ['profit_positive', 'profit_growth', 'revenue_growth', 'roe','dividend_yield','consensus_growth'] as const;
const thresholdField = { dividend_yield:'minDividendYieldPct',consensus_growth:'minConsensusGrowthPct', profit_growth: 'minProfitGrowthPct', revenue_growth: 'minRevenueGrowthPct', roe: 'minRoePct' } as const;

export function parsePoolCodes(text: string) {
  return [...new Set(text.split(/[\s,，、;；]+/).filter(marketCode))];
}

// 旧策略可能省略默认门槛，编辑器和主对话都展示引擎实际采用的配置。
export function describeBlocks(rules: StrategyRules) {
  const values = {
    low: rules.minDrawdownFrom2YHighPct ?? 30, box: rules.maxBoxAmplitudePct ?? 15,
    price: '收盘价 > 箱体上沿', vol: rules.breakoutVolumeRatio ?? 1.5,
    profit_positive: rules.excludeLoss ? '归母净利润 > 0' : null,
    profit_growth: rules.minProfitGrowthPct ?? null, revenue_growth: rules.minRevenueGrowthPct ?? null,
    dividend_yield:rules.minDividendYieldPct??null,consensus_growth:rules.minConsensusGrowthPct??null,
    roe: rules.minRoePct ?? null,
  };
  return Object.entries(blockNames).map(([id, name]) => {
    const key = id as StrategyBlockKey;
    const value = values[key];
    return { key, name, value, state: value === null ? '未添加' : rules.disabledBlocks?.includes(key) ? '已暂停' : '启用中' };
  });
}

// 对比实际配置，旧版缺省字段、空开关清单和重复切换后的默认池视作相同。
function comparableRules(r: StrategyRules) {
  return JSON.stringify([
    r.poolPreset ?? 'bluechip', r.customPoolCodes ?? [], describeBlocks(r), r.boxLookbackDays ?? 50,
    r.excludeST, !!r.excludeChiNext, r.skipLimitUpBuy !== false, r.stopLossPct, r.positionSizePct,
    r.maxPositions, r.scanFrequency, [...r.industries].sort(), r.takeProfitTriggerPct ?? 20, r.takeProfitDrawdownPct ?? 5,
  ]);
}

export function FunnelStrip({ funnel }: { funnel: RealBoxScreenSummary['funnel'] }) {
  return <ol aria-label="筛选漏斗" className="m-0 flex list-none flex-wrap items-center gap-x-1.5 gap-y-1 p-0 text-[11px] text-(--wd-muted)">
    {funnel.map((step, index) => <li key={step.key} title={`本关淘汰 ${step.eliminated} 只，数据不足 ${step.insufficient} 只`}>
      {index > 0 && <span aria-hidden="true" className="mr-1.5">→</span>}
      {step.label} <b className="tabular-nums text-(--wd-ink)"><PulsingValue>{step.remaining}</PulsingValue></b>
    </li>)}
  </ol>;
}

const inputClass = 'rounded border border-(--wd-border-strong) bg-(--wd-panel)! focus:border-(--wd-ink) px-2 py-1 text-(--wd-ink)';
const pill = 'wd-pressable rounded-full border border-(--wd-border) px-2.5 py-1 hover:bg-(--wd-recess) disabled:opacity-50';
const primary = 'wd-pressable rounded bg-(--wd-ink) px-3 py-1.5 font-semibold text-(--wd-panel) disabled:opacity-40';

// 输入中保留空串、负号等中间状态。有效数字立即参与筛选，离开时恢复有效显示值。
function InlineNumber({ label, value, min, max, step = 'any', onChange }: {
  label: string; value: number; min: number; max: number; step?: number | 'any'; onChange: (value: number) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  return <input type="number" aria-label={label} min={min} max={max} step={step}
    className={`${inputClass} w-[4.4rem] tabular-nums`} value={text ?? value}
    onBlur={() => setText(null)} onChange={e => {
      setText(e.target.value);
      if (e.target.value !== '' && e.target.validity.valid) onChange(e.target.valueAsNumber);
    }} />;
}

interface EditorProps {
  strategy: Strategy;
  draftStrategy: Strategy;
  stocks: StockInfo[];
  financials: Record<string, FinancialSnapshot>;
  loading: boolean;
  awaitingSample: boolean;
  poolNote: string;
  isAgentThinking: boolean;
  canUseMainChat: boolean;
  onChange: (rules: StrategyRules) => void;
  onRestore: () => void;
  onSave: (resetLedger: boolean) => void;
  onAskAiOptimize: (userPrompt: string, summary: RealBoxScreenSummary) => Promise<void>;
  history: React.ReactNode;
}

export function StrategyBlocksEditor({ strategy, draftStrategy, stocks, financials, loading, awaitingSample, poolNote,
  isAgentThinking, canUseMainChat, onChange, onRestore, onSave, onAskAiOptimize, history }: EditorProps) {
  const r = draftStrategy.rules;
  const preset = r.poolPreset ?? 'bluechip';
  const [prompt, setPrompt] = useState('');
  const [sending, setSending] = useState(false);
  const [resetLedger, setResetLedger] = useState(false);
  const [codeText, setCodeText] = useState((r.customPoolCodes ?? []).join('，'));
  const dirty = comparableRules(r) !== comparableRules(strategy.rules);
  const summary = useMemo(() => screenRealBoxStocks(draftStrategy, stocks, financials), [draftStrategy, stocks, financials]);
  const blocks = describeBlocks(r);
  const inactiveFinance = financeKeys.filter(key => blocks.find(b => b.key === key)?.state !== '启用中');
  const hasFinance = inactiveFinance.length !== financeKeys.length;
  const patch = (changes: Partial<StrategyRules>) => onChange({ ...r, ...changes });
  const disabled = r.disabledBlocks ?? [];
  function enableFinance(key: typeof financeKeys[number]) {
    const changes: Partial<StrategyRules> = { disabledBlocks: disabled.filter(id => id !== key) };
    if (key === 'profit_positive') changes.excludeLoss = true;
    else changes[thresholdField[key]] = r[thresholdField[key]] ?? (key === 'roe' ? 8 : 0);
    patch(changes);
  }
  function restore() {
    setCodeText((strategy.rules.customPoolCodes ?? []).join('，'));
    setResetLedger(false);
    onRestore();
  }
  function save() { onSave(resetLedger); }
  function numberField(field: keyof Pick<StrategyRules, 'minDrawdownFrom2YHighPct' | 'boxLookbackDays' |
    'maxBoxAmplitudePct' | 'breakoutVolumeRatio' | 'minProfitGrowthPct' | 'minRevenueGrowthPct' | 'minRoePct' | 'minDividendYieldPct' | 'minConsensusGrowthPct' |
    'stopLossPct' | 'positionSizePct' | 'maxPositions' | 'takeProfitTriggerPct' | 'takeProfitDrawdownPct'>,
    label: string, fallback: number, min: number, max: number, integer = false) {
    return <InlineNumber label={label} value={r[field] ?? fallback} min={min} max={max} step={integer ? 1 : 'any'}
      onChange={value => patch({ [field]: value })} />;
  }
  function parameters(key: StrategyBlockKey) {
    switch (key) {
      case 'low': return <>回撤 ≥ {numberField('minDrawdownFrom2YHighPct', '最低回撤', 30, 0, 90)} %</>;
      case 'box': return <>近 {numberField('boxLookbackDays', '横盘交易日数', 50, 5, 180, true)} 日　振幅 ≤ {numberField('maxBoxAmplitudePct', '最大箱体振幅', 15, 2, 60)} %</>;
      case 'vol': return <>量比 ≥ {numberField('breakoutVolumeRatio', '最低量比', 1.5, 0.5, 8)} 倍</>;
      case 'price': return '当日收盘价高于此前箱体上沿';
      case 'profit_positive': return '最新报告期归母净利润大于 0';
      default: return <>{blockNames[key]} ≥ {numberField(thresholdField[key], blockNames[key], key === 'roe' ? 8 : 0,
        key === 'dividend_yield'?0:key==='consensus_growth'?-1000:key==='roe'?-50:-100,
        key==='dividend_yield'||key==='roe'?100:key==='consensus_growth'?10000:1000)} %</>;
    }
  }
  const sliders = {
    low: ['minDrawdownFrom2YHighPct', 30, 0, 90, 1], box: ['maxBoxAmplitudePct', 15, 2, 60, 0.5],
    vol: ['breakoutVolumeRatio', 1.5, 0.5, 8, 0.1],
  } as const;

  return <fieldset disabled={strategy.status === 'archived'} aria-label="策略规则"
    className="min-w-0 divide-y divide-(--wd-border) bg-(--wd-panel) text-xs text-(--wd-ink)">
    <section className="space-y-2 px-4 py-3">
      <form className="flex flex-wrap gap-2" onSubmit={async e => {
        e.preventDefault();
        if (!canUseMainChat || !prompt.trim() || sending || isAgentThinking || strategy.status === 'archived') return;
        setSending(true);
        try { await onAskAiOptimize(prompt, summary); } finally { setSending(false); }
      }}>
        <input aria-label="用大白话优化策略" value={prompt} onChange={e => setPrompt(e.target.value)}
          placeholder="用大白话说出你想怎么调整，例如：筛出的票太少了，扩大到全A绩优池并要求净利正增长、ROE≥8%"
          className={`${inputClass} min-w-40 flex-1 py-2`} />
        <button className={primary} disabled={!canUseMainChat || !prompt.trim() || sending || isAgentThinking}>让 DeepSeek 优化</button>
      </form>
      {!canUseMainChat && <p className="text-[11px] text-(--wd-muted)">在 DeepSeek 主对话中打开鲸盘，即可发送优化请求并确认变更卡片。</p>}
      <div className="flex flex-wrap gap-1.5 text-[11px] text-(--wd-muted)">
        {examples.map(example => <button type="button" key={example} className={pill} onClick={() => setPrompt(example)}>{example}</button>)}
      </div>
    </section>

    <section className="space-y-2.5 px-4 py-3">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="真实股票池">
        {Object.entries(poolNames).map(([id, name]) => <button type="button" key={id} aria-pressed={preset === id}
          className={`wd-pressable rounded-full border px-2.5 py-1 ${preset === id ? 'border-(--wd-ink) bg-(--wd-ink) font-semibold text-(--wd-panel)' : 'border-(--wd-border-strong) text-(--wd-body) hover:bg-(--wd-surface-active)'}`}
          onClick={() => { if (preset !== id) patch({ poolPreset: id as StrategyPoolPreset }); }}>{name}</button>)}
      </div>
      {preset === 'custom' && <input className={`${inputClass} w-full`} aria-label="自定义股票代码"
        placeholder="输入 6 位沪深股票代码，以逗号或空格分隔" value={codeText} onChange={e => {
          setCodeText(e.target.value);
          patch({ customPoolCodes: parsePoolCodes(e.target.value) });
        }} />}
      {poolNote && <p className="text-[11px] text-(--wd-muted)">{poolNote}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        {!awaitingSample && <FunnelStrip funnel={summary.funnel} />}
        <div className="flex flex-wrap items-center gap-2" aria-live="polite">
          {loading && <span className="text-(--wd-muted)">正在拉取真实行情与财报…</span>}
          {!awaitingSample && <strong className="text-[13px] font-bold tabular-nums text-(--wd-ink)">预计命中：突破 <PulsingValue>{summary.counts.breakout}</PulsingValue> · 蓄势 <PulsingValue>{summary.counts.watching}</PulsingValue></strong>}
          {dirty && <><button type="button" onClick={restore}>还原</button><button type="button" className={primary} onClick={save}>保存生效</button></>}
        </div>
      </div>
    </section>

    <section>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
        <h3 className="font-semibold">条件积木</h3>
        {inactiveFinance.length > 0 && <div role="group" aria-label="添加业绩积木" className="flex flex-wrap gap-1.5 text-[11px]">
          {inactiveFinance.map(key => <button className="wd-action" type="button" key={key} onClick={() => enableFinance(key)}>+ {blockNames[key]}</button>)}
        </div>}
      </div>
      <div className="wd-hairline-grid-wrap border-y border-(--wd-border)">
        <div className="wd-hairline-grid grid grid-cols-1 md:grid-cols-2">
          {blocks.filter(b => b.state !== '未添加').map(({ key, name, state }) => {
            const step = summary.funnel.find(s => s.key === key);
            const active = state === '启用中';
            const shape = shapeKeys.some(id => id === key);
            const slider = key === 'low' || key === 'box' || key === 'vol' ? sliders[key] : null;
            return <div key={key} className="space-y-2 px-4 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[10px] text-(--wd-muted)">{shape ? '形态' : '业绩'}</span>
                <strong>{name}</strong>
                {step && !awaitingSample && <span className="text-[11px] text-(--wd-muted)">筛掉 {step.eliminated} 只{step.insufficient > 0 && ` · 缺数 ${step.insufficient}`}</span>}
                <div className="ml-auto flex items-center gap-2">
                  <button type="button" aria-label={`${name}，${state}`} aria-pressed={active}
                    className={`${pill} py-0.5 text-[11px] ${active ? 'bg-(--wd-recess)' : 'text-(--wd-muted)'}`}
                    onClick={() => patch({ disabledBlocks: active ? [...disabled, key] : disabled.filter(id => id !== key) })}>{state}</button>
                  {(key === 'profit_growth' || key === 'revenue_growth' || key === 'roe' || key==='consensus_growth' || key==='dividend_yield') &&
                    <button type="button" aria-label={`删除${name}`} className="px-1 text-(--wd-muted)"
                      onClick={() => patch({ [thresholdField[key]]: null, disabledBlocks: disabled.filter(id => id !== key) })}>×</button>}
                </div>
              </div>
              <div className="flex min-h-7 flex-wrap items-center gap-1.5 text-(--wd-muted)">
                {parameters(key)}
                {slider && <input type="range" aria-label={`拖动调整${name}`} min={slider[2]} max={slider[3]} step={slider[4]}
                  value={r[slider[0]] ?? slider[1]} onChange={e => patch({ [slider[0]]: e.target.valueAsNumber })}
                  className="ml-auto w-20 accent-(--wd-ink)" />}
              </div>
              {key === 'low' && r.minDrawdownFrom2YHighPct === 0 && <p className="text-[11px] text-(--wd-muted)">
                当前存储规则会将 0% 保存为 30%。如需取消回撤限制，可暂停此积木。
              </p>}
            </div>;
          })}
        </div>
      </div>
      {hasFinance && <p className="px-4 py-2 text-[11px] text-(--wd-muted)">业绩积木按东方财富最新已披露财报实时筛选（缺数标为数据不足）；历史价格回测自动跳过最新期财报以防未来函数。</p>}
    </section>

    <section className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {([['excludeST', '排除 ST'], ['excludeChiNext', '排除创业板'], ['skipLimitUpBuy', '涨停跳过买入']] as const).map(([field, label]) =>
          <label key={field} className="flex items-center gap-1"><input type="checkbox" checked={field === 'skipLimitUpBuy' ? r[field] !== false : !!r[field]}
            onChange={e => patch({ [field]: e.target.checked })} />{label}</label>)}
        <label>止损 (%) {numberField('stopLossPct', '止损百分比', 5, 1, 50)}</label>
        <label>单只仓位 (%) {numberField('positionSizePct', '单只仓位百分比', 20, 5, 100)}</label>
        <label>最大持仓 {numberField('maxPositions', '最大持仓', 5, 1, 20, true)}</label>
        <label>盯盘频率 <select className={inputClass} value={r.scanFrequency} onChange={e => patch({ scanFrequency: e.target.value as StrategyRules['scanFrequency'] })}>
          <option value="close_daily">每日收盘后</option><option value="intraday_15m">盘中 15 分钟 + 收盘</option>
        </select></label>
      </div>
      <details className="mt-3 text-(--wd-muted)">
        <summary className="cursor-pointer">行业与移动止盈</summary>
        <div className="my-2 flex flex-wrap gap-2">{ALL_INDUSTRIES.map(name => <button type="button" key={name} className={pill}
          aria-pressed={r.industries.includes(name)} onClick={() => patch({ industries: r.industries.includes(name)
            ? r.industries.filter(i => i !== name) : [...r.industries, name] })}>{r.industries.includes(name) && '✓ '}{name}</button>)}</div>
        <div className="flex flex-wrap gap-3">
          <label>移动止盈门槛 (%) {numberField('takeProfitTriggerPct', '移动止盈门槛', 20, 5, 300)}</label>
          <label>高点回撤止盈 (%) {numberField('takeProfitDrawdownPct', '高点回撤止盈', 5, 1, 50)}</label>
        </div>
      </details>
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-(--wd-border) pt-3">
        <label className="flex items-center gap-2 text-(--wd-muted)"><input type="checkbox" checked={resetLedger}
          onChange={e => setResetLedger(e.target.checked)} />同步重置该策略模拟账本</label>
        {resetLedger && <span role="status" className="wd-enter-fade text-amber-400">保存后将清空该策略历史成交与持仓并恢复初始本金</span>}
        {dirty || resetLedger ? <div className="wd-enter-fade flex flex-wrap items-center gap-3">
          <span role="status" className="text-amber-400">有未保存修改</span>
          <button type="button" onClick={restore}>还原草稿</button>
          <button type="button" onClick={save} className={primary}>保存并生效（升至 v{strategy.version + 1}）</button>
        </div> : <span className="text-(--wd-muted)">当前 v{strategy.version}</span>}
      </div>
      <details className="mt-2 text-(--wd-muted)"><summary className="cursor-pointer">版本历史</summary>{history}</details>
    </section>
  </fieldset>;
}
