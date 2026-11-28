import { PulsingValue } from '../utils/useValuePulse';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { STOCK_MAP, type MarketIndexSnapshot } from '../data/aSharesData';
import { clientFrame, useIndices, useQuoteList } from '../data/useQuoteFeed';
import { evaluateRealBoxStock } from '../engine/realBoxScreener';
import { useBriefingSchedule, useWorkbench } from '../store/useWorkbenchStore';
import type { AppSettings, KlineBar, StockInfo } from '../types';
import { BRIEFING_SCHEDULE_SLOTS, describeBriefingSnapshot, type BriefingSnapshot, type DailyBriefingEnvelope, type DailyBriefingItem } from '../data/dailyBriefingTypes';
import { formatPct, formatPrice, getDirectionHex, getDirectionTextClass } from '../utils/format';
import { IndexTrendSparkline, StockTrendMiniChart } from './TrendSparkline';

const coreCodes = ['000001', '399006', '000300'];
const noBars: KlineBar[] = [];
const section = 'border-b border-slate-800/60';
const header = 'flex min-h-10 flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-slate-800/60 px-4 py-2';
const heading = 'text-[13px] font-semibold text-(--wd-ink)';
const action = 'whitespace-nowrap py-1 text-xs font-semibold text-(--wd-ink) underline-offset-2 hover:underline';
const card = 'wd-interactive min-w-0 bg-(--wd-panel) px-4 py-3.5 text-left hover:bg-(--wd-recess) focus-visible:outline-offset-[-2px]';

function periodStats(closes: number[], minimum: number) {
  const window = closes.slice(-20);
  if (window.length < minimum || !window.every(p => Number.isFinite(p) && p > 0)) return undefined;
  const last = window[window.length - 1];
  const mean = window.reduce((sum, p) => sum + p, 0) / window.length;
  return { last, mean, change: (last - window[0]) / window[0] * 100 };
}

function IndexCard({ index, settings }: { index: MarketIndexSnapshot; settings: AppSettings }) {
  const trend = index.source === 'tencent' ? index.trend : undefined;
  const stats = periodStats(trend ?? [], 2);
  let label = '暂无走势';
  if (stats) {
    label = '区间震荡';
    if (stats.last >= stats.mean && stats.change >= 1) label = '偏强上行';
    if (stats.last < stats.mean && stats.change <= -1) label = '承压回调';
  }
  return (
    <div className="min-w-0 bg-(--wd-panel) px-4 py-3 tabular-nums">
      <div className="flex items-baseline justify-between gap-1 text-xs font-medium">
        <span>{index.name} {index.source !== 'tencent' && <span className="text-[10.5px] font-normal text-slate-500">待行情</span>}</span>
        <span className={getDirectionTextClass(index.changePct, settings.colorScheme)}>{formatPct(index.changePct)}</span>
      </div>
      <div className="my-1 flex min-h-[34px] items-center justify-between gap-1">
        <span className="font-mono text-xl font-bold tracking-tight text-(--wd-ink) tabular-nums"><PulsingValue>{formatPrice(index.price)}</PulsingValue></span>
        <IndexTrendSparkline points={trend} isUp={Boolean(stats && trend && stats.last >= trend[0])}
          colorScheme={settings.colorScheme} theme={settings.theme} />
      </div>
      <div className="flex flex-wrap justify-between gap-x-1 text-[11px] text-slate-500">
        <span>近20日 {formatPct(stats?.change)}</span><span>{label}</span>
      </div>
    </div>
  );
}

interface LiveBreadth {
  source: 'hithink';
  date: string;
  limitUp: number | null;
  opened: number | null;
  sealRatio: number | null;
}

function MarketBreadth({ settings, embedded }: { settings: AppSettings; embedded: boolean }) {
  const [live, setLive] = useState<LiveBreadth | null>(null);
  useEffect(() => {
    if (!embedded) return;
    const ctrl = new AbortController();
    void fetch('/whaledesk-api/breadth', { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!ctrl.signal.aborted && d?.source === 'hithink' && typeof d.date === 'string') {
          setLive(d as LiveBreadth);
        }
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [embedded]);

  if (live && typeof live.limitUp === 'number') {
    const sealed = live.limitUp;
    const ratio = typeof live.sealRatio === 'number' && Number.isFinite(live.sealRatio)
      ? Math.max(0, Math.min(1, live.sealRatio))
      : typeof live.opened === 'number' && Number.isFinite(live.opened) && sealed + live.opened > 0
        ? sealed / (sealed + live.opened) : null;
    return (
      <div className="min-w-0 bg-(--wd-panel) px-4 py-3 tabular-nums" title={`同花顺官方涨停统计 · ${live.date}`}>
        <div className="flex justify-between gap-1 text-xs">
          <span className="font-medium">市场温度 <span className="font-normal text-[10.5px] text-emerald-400">同花顺</span></span>
          <span className="text-slate-400">{live.date.slice(5)}</span>
        </div>
        <div className="my-1 flex h-[34px] items-center">
          <div className="flex h-1 w-full overflow-hidden rounded-full" aria-hidden="true"
            style={{ backgroundColor: ratio === null ? '#94a3b8' : getDirectionHex(false, settings.colorScheme, settings.theme) }}>
            {ratio !== null && <span style={{ width: `${ratio * 100}%`, backgroundColor: getDirectionHex(true, settings.colorScheme, settings.theme) }} />}
          </div>
        </div>
        <div className="flex items-center justify-between gap-0.5 whitespace-nowrap text-[11px] text-slate-500">
          <span className={getDirectionTextClass(1, settings.colorScheme)}>涨停 {sealed}</span>·
          <span>炸板 {live.opened ?? '--'}</span>·
          <span>封板 {ratio === null ? '--' : `${(ratio * 100).toFixed(0)}%`}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="min-w-0 bg-(--wd-panel) px-4 py-3">
      <div className="text-xs font-medium">市场温度</div>
      <div className="mt-3 text-xs text-(--wd-muted)">暂无涨停统计</div>
    </div>
  );
}

function SignalFocus() {
  const { isHarnessEmbedded, sendToHostChat, briefingInput, briefingRevision, setActiveModule,
    setActiveStrategyId, setStrategySubTab, selectStock } = useWorkbench();
  const [{ briefing, snapshot }, setState] = useState<Pick<DailyBriefingEnvelope, 'briefing' | 'snapshot'>>({ briefing: null, snapshot: null });
  const { status: timing } = useBriefingSchedule();
  const [collecting, setCollecting] = useState(false);
  const [waitingFor, setWaitingFor] = useState<string | null>(null);
  const [delayed, setDelayed] = useState(false);
  const attempt = useRef(0);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState('');
  useEffect(() => {
    if (!isHarnessEmbedded || collecting) return;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const res = await fetch('/whaledesk-api/briefing', { signal: ctrl.signal });
        if (!res.ok) throw Error();
        const state: DailyBriefingEnvelope = await res.json();
        if (ctrl.signal.aborted) return;
        setReadError('');
        setState(state);
        if (waitingFor && state.briefing?.snapshotId === waitingFor) {
          setWaitingFor(null);
          setError('');
          return;
        }
      } catch {
        if (!ctrl.signal.aborted) setReadError('暂时无法读取每日精选。');
      }
      if (waitingFor && !ctrl.signal.aborted) timer = setTimeout(read, 3000);
    }
    void read();
    return () => { ctrl.abort(); clearTimeout(timer); };
  }, [isHarnessEmbedded, collecting, briefingRevision, waitingFor, refresh]);

  useEffect(() => {
    if (!waitingFor) return;
    const timer = setTimeout(() => setDelayed(true), 180_000);
    return () => clearTimeout(timer);
  }, [waitingFor]);

  async function collect() {
    const current = ++attempt.current;
    setCollecting(true);
    setWaitingFor(null);
    setDelayed(false);
    setError('');
    setReadError('');
    try {
      const res = await fetch('/whaledesk-api/briefing/collect', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(briefingInput),
      });
      const data = await res.json();
      if (!res.ok || !data.ok || !data.snapshot?.id) throw Error(data.error || '无法采集真实盘面素材');
      const snapshot: BriefingSnapshot = data.snapshot;
      setState(prev => ({ ...prev, snapshot }));
      if (!snapshot.watchlistQuotes.length && !snapshot.announcements.length && !snapshot.positionAlerts.length &&
          !snapshot.strategyHits.some(s => s.breakout.length || s.watching.length)) {
        throw Error('本次未取得可供筛选的真实素材。请核对自选股或稍后重试。');
      }
      setWaitingFor(snapshot.id);
      setCollecting(false);
      const prompt = `请为鲸盘首页筛选今日最值得关注的 1~3 件事。先调用 whaledesk_daily_briefing(action="read", snapshotId="${snapshot.id}") 阅读真实快照，再按优先级调用同一工具 action="save"，使用同一 snapshotId 写回。每条给出分类、urgent、标题、理由和 evidenceType，并附对应股票代码或策略 ID。公告须复制该条素材的原文链接。只引用本次快照的事实，注明缺失数据与交易日。`;
      if (!await sendToHostChat?.(prompt, 'current')) throw Error('未能发送到 DeepSeek 对话，请打开当前会话的鲸盘标签后重试。');
    } catch (e) {
      if (current !== attempt.current) return;
      setWaitingFor(null);
      setError(e instanceof Error ? e.message : '每日精选请求失败，请重试。');
    } finally { if (current === attempt.current) setCollecting(false); }
  }

  function openEvidence(item: DailyBriefingItem) {
    if (item.evidenceType === 'simulation') return setActiveModule('simulation');
    if (item.evidenceType === 'strategy') {
      if (item.strategyId) setActiveStrategyId(item.strategyId);
      setStrategySubTab('screen');
      return setActiveModule('strategy');
    }
    if (item.stockCode) {
      selectStock(item.stockCode, { switchToMarket: true, period: 'day',
        detailTab: item.evidenceType === 'announcement' ? 'filings' : 'financial' });
    } else { setActiveModule('market'); }
  }

  const pending = collecting || (!!waitingFor && !delayed);
  const items = briefing?.items ?? [];
  const generated = briefing && new Date(briefing.generatedAt);
  const time = generated?.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Shanghai' });
  const day = (date: Date) => date.toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const stamp = generated && day(generated) !== day(new Date()) ? day(generated) + ' ' + time : time;
  const status = briefing ? `DeepSeek 精选 · ${stamp}${briefing.dataDate ? ' · 数据日 ' + briefing.dataDate.slice(5) : ''}` : '待 AI 筛选';
  const columns = items.length === 3 ? '@min-[44rem]:grid-cols-3' : items.length === 2 ? '@min-[44rem]:grid-cols-2' : '';
  return (
    <section className={section}>
      <header className={header}>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className={heading}>AI 筛选 · 今日最关心的 3 件事</h2>
          <span className="rounded-full border border-(--wd-border-strong) px-2 py-0.5 text-[11px] text-(--wd-body)">{status}</span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {isHarnessEmbedded && <button type="button" disabled={pending} aria-busy={pending} onClick={() => void collect()}
            className="wd-pressable rounded-full bg-(--wd-ink) px-3 py-1 text-xs font-semibold text-(--wd-panel)">
            {pending && <span aria-hidden="true" className="wd-spinner mr-1 align-middle" />}
            {collecting ? '采集中…' : waitingFor && !delayed ? '等待 DeepSeek 回写…' : briefing || waitingFor ? '重新筛选' : '让 DeepSeek 筛选'}
          </button>}
          {(waitingFor || readError) && <button type="button" className={action} onClick={() => setRefresh(n => n + 1)}>刷新</button>}
          <button type="button" className={action} onClick={() => setActiveModule('simulation')}>全部信号 →</button>
        </div>
      </header>
      {isHarnessEmbedded && timing?.schedule.config.enabled && <div className="px-4 py-2 text-xs text-(--wd-body)">
        <button type="button" title="调整精选定时" onClick={() => setActiveModule('settings')}
          className="text-left hover:text-(--wd-ink) hover:underline">
          定时：{BRIEFING_SCHEDULE_SLOTS.filter(s => timing.schedule.config.slots.includes(s.slot))
            .map(s => s.label + ' ' + s.time).join(' · ') || '未选档位'}
          {timing.nextRun && ' · 下次 ' + timing.nextRun.displayText}
        </button>
        {['skipped_no_data', 'skipped_unchanged', 'dispatched', 'error'].includes(timing.schedule.lastOutcome) &&
          timing.schedule.lastMessage && <p role="status" className="mt-1">{timing.schedule.lastMessage}</p>}
      </div>}
      {items.length > 0 ? <div key={briefing?.generatedAt} className="wd-enter-fade wd-hairline-grid-wrap">
        <div className={`grid grid-cols-1 wd-hairline-grid ${columns}`}>
          {items.map(item => <article key={item.priority} className={`flex min-w-0 flex-col gap-2 bg-(--wd-panel) px-4 py-3.5 ${item.urgent ? 'border-l-[2.5px] border-l-rose-500' : ''}`}>
            <div className="flex items-center gap-2 text-[11px] text-(--wd-body)">
              <span className="font-mono text-[13px] font-bold text-(--wd-ink)">0{item.priority}</span>
              {item.urgent && <span className="rounded-full bg-rose-700 px-2 py-0.5 font-semibold text-white">强提醒</span>}
              {(!item.urgent || item.category !== '强提醒') && <span>{item.category}</span>}
            </div>
            <h3 className="break-words text-sm font-bold leading-snug text-(--wd-ink)">{item.title}</h3>
            <p className="line-clamp-3 break-words text-xs leading-relaxed text-(--wd-body)" title={item.reason}>{item.reason}</p>
            <footer className="mt-auto flex flex-wrap items-baseline gap-x-2 text-[11px] text-(--wd-body)">
              <span className="mr-auto">{[item.stockName, item.stockCode, item.strategyName].filter(Boolean).join(' · ') ||
                { announcement: '巨潮公告', stock: '腾讯日 K', strategy: '箱体策略', simulation: '模拟持仓' }[item.evidenceType]}</span>
              {item.evidenceType === 'announcement' && item.filingUrl &&
                <a className={action} href={item.filingUrl} title={item.filingTitle} target="_blank" rel="noopener noreferrer">公告原文</a>}
              <button className={action} type="button" onClick={() => openEvidence(item)}>核对 →</button>
            </footer>
          </article>)}
        </div>
      </div> : <div className="px-4 py-3.5 text-xs leading-relaxed text-(--wd-body)">
        {!isHarnessEmbedded ? '当前为独立预览模式（无 DeepSeek 宿主连接）。请在 DeepSeek Harness 中打开鲸盘，点击「让 DeepSeek 筛选」生成基于真实行情与公告的每日 3 件事。'
          : snapshot ? <><p>{describeBriefingSnapshot(snapshot)}{snapshot.dataDate && ' · 数据日 ' + snapshot.dataDate.slice(5)}</p>
            <p>{waitingFor ? '素材已交给 DeepSeek，精选回写后将在这里显示。' : '点击「让 DeepSeek 筛选」，根据真实素材生成每日精选。'}</p></>
          : '点击「让 DeepSeek 筛选」，实时采集腾讯行情、策略真实日 K、巨潮公告与模拟盘持仓，交由 DeepSeek 研判。'}
      </div>}
      {(error || readError || (waitingFor && delayed)) && <p role="status" className="wd-enter-fade px-4 pb-3 text-xs text-(--wd-body)">
        {error || readError || '尚未收到本次精选，可查看当前 DeepSeek 对话或重新筛选。'}
      </p>}
    </section>
  );
}

function StockCard({ code, quote }: { code: string; quote?: StockInfo }) {
  const { settings, strategies, selectStock } = useWorkbench();
  // 列表只返回股票对象。复用同一笔日线请求的缓存，核对来源后再展示价格与走势。
  const [verified, setVerified] = useState<{ quote: StockInfo; stock?: StockInfo }>();
  useEffect(() => {
    if (!quote) return;
    let active = true;
    void clientFrame(code).then(frame => {
      if (active) setVerified({ quote, stock: frame.source === 'tencent' ? frame.stock : undefined });
    }).catch(() => {});
    return () => { active = false; };
  }, [code, quote]);
  const stock = verified?.quote === quote ? verified?.stock : undefined;
  const bars = stock?.bars ?? noBars;
  const last = bars.at(-1);
  const suspended = Boolean(stock?.isSuspendedToday || last?.isSuspended);
  const price = !suspended && last && Number.isFinite(last.close) && last.close > 0 ? last.close : undefined;
  const prev = bars.at(-2)?.close;
  const daily = price && prev && Number.isFinite(prev) && prev > 0 ? (price - prev) / prev * 100 : undefined;
  const stats = suspended ? undefined : periodStats(bars.slice(-20).map(bar => bar.close), 20);
  const box = useMemo(() => {
    if (!stock || !stock.bars.length || suspended) return undefined;
    const hits = strategies.filter(s => s.status === 'running' && s.kind === 'box_breakout')
      .map(s => evaluateRealBoxStock(s, stock));
    return hits.find(hit => hit.status === 'breakout') ?? hits.find(hit => hit.status === 'watching');
  }, [stock, strategies, suspended]);
  let label = '暂无走势';
  if (suspended) label = '停牌';
  else if (box) label = box.status === 'breakout' ? '放量突破' : '箱体蓄势';
  else if (stats) label = stats.last >= stats.mean ? '均线上行' : '均线下运行';

  return (
    <button type="button" className={`${card} flex flex-col gap-2`} onClick={() => selectStock(code, { switchToMarket: true })}>
      <span className="flex w-full items-start justify-between gap-2">
        <span className="min-w-0">
          <span className="block break-words text-sm font-bold leading-snug text-(--wd-ink)">{quote?.name ?? STOCK_MAP[code]?.name ?? '名称待更新'}</span>
          <span className="block font-mono text-[10.5px] text-slate-500">{code}</span>
        </span>
        <span className="shrink-0 text-right font-mono tabular-nums">
          <span className="block text-base font-bold leading-snug text-(--wd-ink)">{formatPrice(price)}</span>
          <span className={`block text-[11px] ${getDirectionTextClass(daily, settings.colorScheme)}`}>{formatPct(daily)}</span>
        </span>
      </span>
      <StockTrendMiniChart bars={bars} suspended={suspended} colorScheme={settings.colorScheme} theme={settings.theme}
        boxUpper={box?.boxUpper ?? undefined} boxLower={box?.boxLower ?? undefined} />
      <span className="flex w-full justify-between text-[11px] text-slate-500">
        <span className="tabular-nums">20日 {formatPct(stats?.change)}</span><span>{label}</span>
      </span>
    </button>
  );
}

function WatchlistFocus() {
  const { watchlists, activeWatchlistId, setActiveWatchlistId, setActiveModule } = useWorkbench();
  const group = watchlists.find(w => w.id === activeWatchlistId) ?? watchlists[0];
  const watchCodes = group?.stockCodes.slice(0, 6) ?? [];
  const quotes = useQuoteList(watchCodes);
  const showManageCard = watchCodes.length > 0 && watchCodes.length < 6;
  return (
    <section>
      <header className={header}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <h2 className={heading}>我关注的股票趋势</h2>
          <div role="group" aria-label="自选分组" className="flex max-w-full flex-wrap items-center gap-1">
            {watchlists.map(w => (
              <button key={w.id} type="button" aria-pressed={group?.id === w.id} onClick={() => setActiveWatchlistId(w.id)}
                className="wd-pressable rounded-full border border-(--wd-border-strong) px-2.5 py-1 text-[11px] text-(--wd-body) aria-[pressed=false]:hover:bg-(--wd-hover) aria-pressed:border-(--wd-ink) aria-pressed:bg-(--wd-ink) aria-pressed:font-semibold aria-pressed:text-(--wd-panel)">
                {w.name}
              </button>
            ))}
          </div>
        </div>
        <button type="button" className={action} onClick={() => setActiveModule('market')}>行情看盘 →</button>
      </header>
      {watchCodes.length === 0 ? <p key={group?.id} className="wd-enter-fade px-4 py-6 text-xs text-slate-500">当前分组暂无关注股</p> : (
        <div className="wd-hairline-grid-wrap">
          <div key={group?.id} className="wd-panel-enter grid grid-cols-1 wd-hairline-grid @min-[34rem]:grid-cols-2 @min-[50rem]:grid-cols-3">
            {watchCodes.map(code => <StockCard key={code} code={code} quote={quotes[code]} />)}
            {showManageCard && (
              <button type="button" onClick={() => setActiveModule('market')}
                className="group flex min-w-0 flex-col items-center justify-center gap-1 bg-(--wd-panel) px-4 py-3.5 text-center hover:bg-(--wd-recess) focus-visible:outline-offset-[-2px]">
                <Plus aria-hidden="true" className="size-4 text-slate-400" strokeWidth={1.5} />
                <span className="text-xs font-medium text-slate-400 group-hover:text-(--wd-ink)">添加或管理关注股</span>
                <span className="text-[11px] text-slate-500">前往行情页搜索全 A 股</span>
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export function HomeView() {
  const { settings, isHarnessEmbedded } = useWorkbench();
  const indices = useIndices();
  const core = coreCodes.flatMap(code => indices.filter(index => index.code === code));
  const up = core.filter(index => (index.changePct ?? 0) > 0).length;
  const down = core.filter(index => (index.changePct ?? 0) < 0).length;
  const flat = core.filter(index => index.changePct === 0).length;
  return (
    <div className="@container h-full overflow-y-auto bg-(--wd-panel) text-(--wd-ink)">
      <section className={section}>
        <header className={header}>
          <h2 className={heading}>大盘趋势</h2>
          <span className="text-[11px] tabular-nums text-slate-500">{up + down + flat ? `${up} 涨 · ${down} 跌${flat ? ` · ${flat} 平` : ''}` : '待指数行情'}</span>
        </header>
        <div className="wd-hairline-grid-wrap">
          <div className="grid grid-cols-1 wd-hairline-grid @min-[32rem]:grid-cols-2 @min-[50rem]:grid-cols-4">
            {core.map(index => <IndexCard key={index.code} index={index} settings={settings} />)}
            <MarketBreadth settings={settings} embedded={isHarnessEmbedded} />
          </div>
        </div>
      </section>
      <SignalFocus />
      <WatchlistFocus />
    </div>
  );
}
