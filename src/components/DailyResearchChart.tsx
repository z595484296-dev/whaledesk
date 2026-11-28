import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { dispose, init, registerIndicator, registerOverlay, type Chart, type KLineData } from 'klinecharts';
import type { KlineChart } from './KlineChart';
import { useWorkbench } from '../store/useWorkbenchStore';
import { MA, dailyLevels, formatLevel } from '../engine/dailyFormula';
import { studySignature } from '../data/studySignature';

type ChartProps = React.ComponentProps<typeof KlineChart>;

interface Study {
  id: string;
  code: string;
  adj: string;
  name: string;
  start: string;
  end: string;
  count: number;
  strategy: string;
  checks: { key: string; name: string; rule: string; value: string | null; pass: boolean | null }[];
  answer?: string;
  high: number;
  low: number;
}

const timestamp = (date: string) => Date.parse(date + 'T12:00:00+08:00');
const maPeriods = [5, 10, 30, 60];
const checkLabels: Record<string, string> = { low: '回撤', box: '横盘', price: '突破', vol: '放量' };

// 图中均线沿用策略引擎的计算口径，历史不足的点留空。
registerIndicator({
  name: 'WHALE_DAILY_MA',
  shortName: 'MA',
  series: 'price',
  precision: 2,
  calcParams: maPeriods,
  figures: maPeriods.map(n => ({ key: 'ma' + n, title: 'MA' + n + ': ', type: 'line' as const })),
  calc: bars => {
    const closes = bars.map(bar => bar.close);
    const series = maPeriods.map(n => MA(closes, n));
    return bars.map((_, i) => Object.fromEntries(
      maPeriods.flatMap((n, j) => series[j][i] === null ? [] : [['ma' + n, series[j][i]]]),
    ));
  },
});

registerOverlay({
  name: 'whaleStudyRegion',
  totalStep: 3,
  needDefaultPointFigure: false,
  createPointFigures: ({ coordinates, overlay }) => {
    if (coordinates.length < 2) return [];
    const [first, last] = coordinates;
    const x = Math.min(first.x, last.x);
    const y = Math.min(first.y, last.y);
    const rectHeight = Math.abs(last.y - first.y);
    const rectBottom = y + rectHeight;
    let labelY = y + 3;
    let labelBaseline: 'top' | 'bottom' = 'top';
    // 为主图顶部 OHLCV 与 MA 两行图例预留 56px。
    if (y < 56) {
      if (rectBottom >= 76) {
        labelY = rectBottom - 4;
        labelBaseline = 'bottom';
      } else {
        labelY = Math.max(56, rectBottom + 4);
      }
    }
    return [
      {
        type: 'rect',
        attrs: { x, y, width: Math.abs(last.x - first.x), height: rectHeight },
        styles: { style: 'stroke', borderColor: 'rgba(100, 116, 139, 0.72)', borderSize: 1.5 },
      },
      {
        type: 'text',
        attrs: { x: x + 3, y: labelY, text: String(overlay.extendData || '研究选区'), baseline: labelBaseline },
        styles: {
          color: '#ffffff', backgroundColor: 'rgba(17, 19, 23, 0.76)', size: 11,
          paddingLeft: 5, paddingRight: 5, paddingTop: 2, paddingBottom: 2, borderRadius: 3,
        },
      },
    ];
  },
});

// 宿主按同一研究 ID 读取选区、回填回答。
const prompt = (s: Study) =>
  '请用 whaledesk_chart_research 工具 action=read 读取研究 ' + s.id + '（' + s.name + ' ' + s.start + ' 至 ' + s.end + '）。逐项解释低位回撤、横盘振幅、收盘突破、放量哪些满足、哪些不满足或资料不足，列出依据，不使用未来行情。先写「突破价 X.XX 元，量比 X.XXXX 倍」，按工具 formula.upper 与 formula.volumeRatio 四舍五入；缺失写无法判断，不自行估算。请务必再次调用同一工具 action=save、id=' + s.id + '，把你完整的中文解释放在 answer，保存到图上，然后回复摘要。';

export function DailyResearchChart(p: ChartProps) {
  const { sendToHostChat } = useWorkbench();
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<Chart | null>(null);
  const latest = useRef(p);
  useLayoutEffect(() => { latest.current = p; });
  const updateBarRef = useRef<((bar: KLineData) => void) | undefined>(undefined);

  const [rows, setRows] = useState<Study[]>([]);
  const [pick, setPick] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState('');
  const code = p.stock.code;
  const adj = p.adjustMode;
  const submitSeqRef = useRef(0);
  const activeCodeRef = useRef(code);
  const activeAdjRef = useRef(adj);
  const [preview, setPreview] = useState<ChartProps['selectedRange']>();
  const data = useMemo(() => p.stock.bars.map(({ date, open, close, high, low, volume }) => ({
    timestamp: timestamp(date), open, close, high, low, volume,
  })), [p.stock.bars]);
  const dataRef = useRef(data);
  useLayoutEffect(() => { dataRef.current = data; }, [data]);
  const range = p.selectedRange;
  const chosen = rows.find(row => row.id === pick) || (range
    ? rows.find(row => row.start === range.startDate && row.end === range.endDate)
    : rows[0]);
  const a = range?.startDate ?? chosen?.start;
  const b = range?.endDate ?? chosen?.end;
  const formula = useMemo(() => b ? dailyLevels(p.stock.bars, p.stock.bars.findIndex(bar => bar.date === b), 50) : null, [b, p.stock.bars]);

  // 每个证券、复权组合单独轮询；返回旧页面的请求不能覆盖当前记录。
  useLayoutEffect(() => {
    activeCodeRef.current = code;
    activeAdjRef.current = adj;
    setRows([]);
    setPick('');
    setNotice('');
    setManual('');
    setBusy(false);
    setPreview(undefined);
    return () => { ++submitSeqRef.current; };
  }, [code, adj]);

  useEffect(() => {
    let live = true;
    const read = async () => {
      try {
        const response = await fetch('/whaledesk-api/studies?code=' + code + '&adj=' + adj);
        if (response.ok) {
          const studies = await response.json();
          if (live && activeCodeRef.current === code && activeAdjRef.current === adj && Array.isArray(studies)) setRows(studies);
        }
      } catch {
        // 独立预览无法连接宿主时仍可看盘，下一次轮询继续读取。
      }
    };
    void read();
    const timer = setInterval(read, 3000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [code, adj]);

  useLayoutEffect(() => {
    const node = el.current;
    if (!node) return;
    const instance = init(node);
    if (!instance) return;
    chart.current = instance;
    instance.setTimezone('Asia/Shanghai');
    instance.setLocale('zh-CN');
    instance.setDataLoader({
      getBars: ({ type, callback }) => callback(type === 'init' ? dataRef.current.slice() : [], false),
      subscribeBar: ({ callback }) => { updateBarRef.current = callback; },
      unsubscribeBar: () => { updateBarRef.current = undefined; },
    });
    instance.setSymbol({ ticker: code, pricePrecision: 2, volumePrecision: 0 });
    instance.setPeriod({ type: 'day', span: 1 });
    instance.setOffsetRightDistance(16);
    const observer = new ResizeObserver(() => instance.resize());
    observer.observe(node);
    return () => {
      observer.disconnect();
      dispose(node);
      chart.current = null;
      updateBarRef.current = undefined;
    };
  }, [code]);

  useLayoutEffect(() => {
    const instance = chart.current;
    if (!instance) return;
    const current = instance.getDataList();
    let first = 0;
    while (first < current.length && first < data.length) {
      const old = current[first];
      const next = data[first];
      if (old.timestamp !== next.timestamp || old.open !== next.open || old.high !== next.high ||
          old.low !== next.low || old.close !== next.close || old.volume !== next.volume) break;
      first++;
    }
    if (first === current.length && first === data.length) return;
    const update = updateBarRef.current;
    if (update && data.length >= current.length && (first === current.length ||
        (first === current.length - 1 && current[first].timestamp === data[first].timestamp))) {
      for (let i = first; i < data.length; i++) update(data[i]);
      return;
    }

    // v10 的 resetData 会恢复初始右边距。历史修订时用可见交易日恢复平移位置。
    const anchor = current[instance.getVisibleRange().from]?.timestamp;
    const pixelAtAnchor = () => {
      const point = instance.convertToPixel({ timestamp: anchor });
      return Array.isArray(point) ? point[0]?.x : point.x;
    };
    const before = anchor === undefined ? undefined : pixelAtAnchor();
    instance.resetData();
    if (before !== undefined && data.length) {
      const after = pixelAtAnchor();
      if (after !== undefined && after !== before) instance.scrollByDistance(before - after);
    }
  }, [code, data]);

  useLayoutEffect(() => {
    const instance = chart.current;
    if (!instance) return;
    instance.setStyles(p.theme === 'dark' ? 'dark' : 'light');
    const gridColor = p.theme === 'dark' ? 'rgba(255,255,255,0.05)' : 'rgba(15,23,42,0.06)';
    const up = p.colorScheme === 'cn' ? '#de5058' : '#1a9b80';
    const down = p.colorScheme === 'cn' ? '#1a9b80' : '#de5058';
    instance.setStyles({
      grid: { horizontal: { color: gridColor }, vertical: { color: gridColor } },
      candle: { bar: {
        upColor: up, downColor: down, upBorderColor: up, downBorderColor: down,
        upWickColor: up, downWickColor: down,
      } },
    });
  }, [code, p.theme, p.colorScheme]);

  useLayoutEffect(() => {
    const instance = chart.current;
    if (!instance) return;
    const names = p.mainOverlays.map(name => name === 'MA' ? 'WHALE_DAILY_MA' : name);
    const active = instance.getIndicators({ paneId: 'candle_pane' });
    for (const ind of active) {
      if (!names.some(name => name === ind.name)) instance.removeIndicator({ id: ind.id });
    }
    for (const name of names) {
      if (!active.some(ind => ind.name === name)) instance.createIndicator({ name, paneId: 'candle_pane' }, true);
    }
  }, [code, p.mainOverlays]);

  useLayoutEffect(() => {
    const instance = chart.current;
    if (!instance) return;
    instance.createIndicator({ name: p.subIndicator, paneId: 'whale_sub' });
  }, [code, p.subIndicator]);

  useLayoutEffect(() => {
    const node = el.current;
    const instance = chart.current;
    if (!node || !instance) return;
    const indexAt = (clientX: number) => {
      const x = clientX - node.getBoundingClientRect().left;
      const result = instance.convertFromPixel([{ x, y: 30 }], { paneId: 'candle_pane' });
      const point = Array.isArray(result) ? result[0] : result;
      return Math.min(latest.current.stock.bars.length - 1, Math.max(0, Math.round(point?.dataIndex ?? NaN)));
    };

    // 框选模式和 Shift 拖动共用日线索引，反向拖动也按交易日先后保存。
    let drag: { id: number; startDate: string } | undefined;
    const rangeAt = (clientX: number) => {
      const bars = latest.current.stock.bars;
      const start = bars.findIndex(bar => bar.date === drag?.startDate);
      const end = indexAt(clientX);
      if (start < 0 || !bars[end]) return undefined;
      return { startDate: bars[Math.min(start, end)].date, endDate: bars[Math.max(start, end)].date, barsCount: Math.abs(end - start) + 1 };
    };
    const pointerDown = (event: PointerEvent) => {
      if (drag || event.button !== 0 || (!latest.current.selectRangeMode && !event.shiftKey)) return;
      const bar = latest.current.stock.bars[indexAt(event.clientX)];
      if (!bar) return;
      drag = { id: event.pointerId, startDate: bar.date };
      setPreview({ startDate: bar.date, endDate: bar.date, barsCount: 1 });
      event.preventDefault();
      event.stopImmediatePropagation();
      node.setPointerCapture(event.pointerId);
    };
    const pointerMove = (event: PointerEvent) => {
      if (drag?.id !== event.pointerId) return;
      event.stopImmediatePropagation();
      const next = rangeAt(event.clientX);
      setPreview(prev => prev?.startDate === next?.startDate && prev?.endDate === next?.endDate &&
        prev?.barsCount === next?.barsCount ? prev : next);
    };
    const clearDrag = () => {
      const id = drag?.id;
      drag = undefined;
      if (id !== undefined && node.hasPointerCapture(id)) node.releasePointerCapture(id);
      setPreview(undefined);
    };
    const pointerUp = (event: PointerEvent) => {
      if (drag?.id !== event.pointerId) return;
      const selected = rangeAt(event.clientX);
      clearDrag();
      event.preventDefault();
      event.stopImmediatePropagation();
      if (selected && selected.barsCount > 1) {
        setPick('');
        setManual('');
        setNotice('');
        latest.current.onRangeSelected(selected);
      }
    };
    const cancel = (event: PointerEvent) => { if (drag?.id === event.pointerId) clearDrag(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !drag || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      const origin = event.composedPath()[0] as HTMLElement | undefined;
      if (origin?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(origin?.tagName ?? '')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      clearDrag();
    };
    window.addEventListener('keydown', escape, true);
    // klinecharts also starts a native touch pan independently of Pointer Events.
    const blockChartTouchStart = (event: TouchEvent) => {
      if (drag) event.stopImmediatePropagation();
    };
    node.addEventListener('pointerdown', pointerDown, true);
    node.addEventListener('touchstart', blockChartTouchStart, true);
    node.addEventListener('pointermove', pointerMove, true);
    node.addEventListener('pointerup', pointerUp, true);
    node.addEventListener('pointercancel', cancel, true);
    node.addEventListener('lostpointercapture', cancel, true);
    return () => {
      node.removeEventListener('pointerdown', pointerDown, true);
      node.removeEventListener('touchstart', blockChartTouchStart, true);
      node.removeEventListener('pointermove', pointerMove, true);
      node.removeEventListener('pointerup', pointerUp, true);
      node.removeEventListener('pointercancel', cancel, true);
      node.removeEventListener('lostpointercapture', cancel, true);
      window.removeEventListener('keydown', escape, true);
      if (drag && node.hasPointerCapture(drag.id)) node.releasePointerCapture(drag.id);
    };
  }, [code, adj]);

  useEffect(() => {
    if (p.locatedDate) chart.current?.scrollToTimestamp(timestamp(p.locatedDate));
  }, [p.locatedDate]);

  useEffect(() => {
    if (chosen && !range) chart.current?.scrollToTimestamp(timestamp(chosen.end));
  }, [chosen?.id, code, adj]);

  useEffect(() => {
    const instance = chart.current;
    if (!instance) return;
    instance.removeOverlay({ groupId: 'whale' });

    const addRegion = (start: string, end: string, high: number, low: number, label: string, id: string, editable = false) =>
      instance.createOverlay({
        id, name: 'whaleStudyRegion', groupId: 'whale', lock: !editable, extendData: label,
        points: [{ timestamp: timestamp(start), value: high }, { timestamp: timestamp(end), value: low }],
        onPressedMoveEnd: ({ overlay }) => {
          if (editable) {
            const [upper, lower] = overlay.points;
            if (upper?.value == null || lower?.value == null) return false;
            latest.current.onUpdateBoxPrice(id, 'upper', Math.max(upper.value, lower.value));
            latest.current.onUpdateBoxPrice(id, 'lower', Math.min(upper.value, lower.value));
          }
          return false;
        },
      });

    if (a && b) {
      const bars = p.stock.bars.filter(bar => bar.date >= a && bar.date <= b);
      if (bars.length) {
        let label = '研究选区';
        if (p.showAiLayer && chosen?.answer) {
          const checks = chosen.checks.map(check =>
            (check.pass === null ? '?' : check.pass ? '✓' : '×') + (checkLabels[check.key] || check.name));
          label = 'DeepSeek · ' + chosen.checks.filter(check => check.pass === true).length
            + '/' + chosen.checks.length + '　' + checks.join(' ');
        }
        addRegion(a, b, Math.max(...bars.map(bar => bar.high)), Math.min(...bars.map(bar => bar.low)), label, 'selection');
      }
    }

    if (!p.showAiLayer) return;
    for (const ann of p.annotations) {
      if (ann.kind === 'box' && ann.startDate && ann.endDate && ann.upperPrice && ann.lowerPrice) {
        addRegion(ann.startDate, ann.endDate, ann.upperPrice, ann.lowerPrice, ann.label, ann.id, p.adjustMode === 'qfq');
      } else if (ann.price) {
        instance.createOverlay({
          id: ann.id, groupId: 'whale', name: ann.kind === 'hline' ? 'horizontalStraightLine' : 'simpleAnnotation',
          lock: true, extendData: ann.label,
          points: [{ timestamp: timestamp(ann.date || p.stock.bars.at(-1)!.date), value: ann.price }],
        });
      }
    }
  }, [a, b, chosen, code, adj, p.stock.bars, p.annotations, p.showAiLayer]);

  async function submit() {
    if (!a || !b || busy) return;
    const reqId = ++submitSeqRef.current;
    const targetCode = code;
    const targetAdj = adj;
    const isCurrent = () => submitSeqRef.current === reqId &&
      activeCodeRef.current === targetCode && activeAdjRef.current === targetAdj;
    setBusy(true);
    setNotice('');
    try {
      let study = chosen;
      if (!study || study.start !== a || study.end !== b) {
        const response = await fetch('/whaledesk-api/studies', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code, adj, start: a, end: b, formula,
            signature: studySignature(p.stock.bars.filter(bar => bar.date >= a && bar.date <= b)),
          }),
        });
        const result = await response.json();
        if (!isCurrent()) return;
        if (!response.ok) throw Error(result.error || '无法保存选区');
        const saved = result as Study;
        setRows(previous => isCurrent() ? [saved, ...previous.filter(row => row.id !== saved.id)] : previous);
        study = saved;
      }
      if (!isCurrent()) return;
      setPick(study.id);
      if (!study.answer) {
        const msg = prompt(study);
        const received = await sendToHostChat?.(msg);
        if (!isCurrent()) return;
        if (received) {
          setNotice('已交给 DeepSeek，回答将回到此图。');
        } else {
          setManual(msg);
          setNotice('Harness 尚未确认接收，将下方提问发到新会话即可回填。');
        }
      }
    } catch (error) {
      if (isCurrent()) setNotice((error as Error).message);
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-(--wd-panel)">
      <div className="relative min-h-0 flex-1">
        <div
          ref={el}
          data-testid="whale-klinechart"
          className="h-full"
          style={{ touchAction: p.selectRangeMode ? 'none' : undefined, cursor: p.selectRangeMode ? 'crosshair' : undefined }}
        />
        {preview && (
          <div data-testid="whale-range-preview" className="pointer-events-none absolute bottom-1 left-2 rounded bg-(--wd-panel) px-2 py-1 text-xs tabular-nums text-(--wd-ink) shadow">
            框选 {preview.startDate} ～ {preview.endDate} · {preview.barsCount} 个交易日
          </div>
        )}
      </div>
      <div data-testid="whale-chart-study" className="max-h-[48%] shrink-0 overflow-y-auto text-xs">
        {(range || chosen || rows.length > 0) && (
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-slate-800 px-4 py-2">
            <div className="min-w-0 space-y-1 font-mono text-[11px] tabular-nums text-slate-300">
              {a && b && <div>{a} ～ {b} · {range?.barsCount ?? chosen?.count} 根</div>}
              {b && (
                <div data-testid="whale-formula-values" className="rounded bg-(--wd-recess) px-2 py-1 leading-relaxed">
                  {b} · {adj === 'none' ? '不复权' : '前复权'} · 前50根突破价 {formatLevel(formula?.upper, 2)} 元 · 量比 {formatLevel(formula?.volumeRatio, 4)} 倍
                </div>
              )}
            </div>
            <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-1.5">
              {(range || (chosen && !chosen.answer)) && (
                <button type="button" disabled={busy} onClick={submit} className="wd-pressable rounded-md bg-(--wd-ink) px-2.5 py-1.5 text-[11px] font-semibold text-(--wd-panel) hover:opacity-85 disabled:opacity-50">
                  {busy ? '正在保存…' : '请 DeepSeek 解释策略条件'}
                </button>
              )}
              {range && (
                <button type="button" onClick={() => { p.onRangeSelected(undefined); setManual(''); }} className="wd-pressable rounded-md border border-slate-700/80 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800/40">
                  取消框选
                </button>
              )}
              {rows.length > 0 && (
                <label className="flex max-w-full items-center gap-1.5 whitespace-nowrap text-[11px] text-slate-400">
                  图上研究
                  <select
                    className="min-w-0 rounded-md border border-slate-700/80 bg-[#0a101b] px-2 py-1 text-[11px] text-slate-200"
                    value={chosen?.id ?? ''}
                    onChange={e => {
                      p.onRangeSelected(undefined);
                      setPick(e.target.value);
                      const record = rows.find(row => row.id === e.target.value);
                      if (record) chart.current?.scrollToTimestamp(timestamp(record.end));
                    }}
                  >
                    <option value="" disabled>选择记录</option>
                    {rows.map(row => <option key={row.id} value={row.id}>{row.start} → {row.end} · {row.answer ? '已回答' : '待回答'}</option>)}
                  </select>
                </label>
              )}
            </div>
          </div>
        )}

        {chosen && (
          <details key={chosen.id} open className="group border-t border-slate-800">
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2 hover:bg-slate-800/40 [&::-webkit-details-marker]:hidden">
              <ChevronDown aria-hidden className="h-3 w-3 -rotate-90 text-slate-400 group-open:rotate-0" />
              <span className="mr-1 font-semibold text-slate-100">{chosen.strategy}</span>
              {chosen.checks.map(check => (
                <span key={check.key} className={`rounded px-1.5 py-0.5 text-[11px] ${
                  check.pass === null ? 'bg-(--wd-recess) text-slate-400'
                    : check.pass ? 'bg-emerald-500/10 text-emerald-400' : 'bg-rose-500/10 text-rose-400'
                }`}>
                  {check.pass === null ? '？' : check.pass ? '✓' : '×'}{check.name}
                </span>
              ))}
            </summary>
            <div data-testid="whale-model-answer" className="max-h-32 overflow-auto px-4 pt-1 pb-3 leading-relaxed whitespace-pre-wrap break-words text-slate-300">
              <span key={chosen.answer ? 'answered' : 'pending'} className="wd-enter-fade">{chosen.answer || '选区已保存，尚无模型回答。'}</span>
            </div>
          </details>
        )}
        {notice && <div role="status" key={notice} className="wd-enter-fade mx-4 my-2 rounded-md border border-slate-800 px-2.5 py-1.5 leading-relaxed text-slate-300">{notice}</div>}
        {manual && (
          <div className="wd-enter-fade px-4 pb-2">
            <textarea
              aria-label="发送给 Harness 的提问"
              readOnly
              rows={3}
              value={manual}
              onFocus={e => e.target.select()}
              className="block w-full rounded-md border border-slate-700/80 bg-(--wd-recess) px-2.5 py-2 leading-relaxed text-slate-200"
            />
          </div>
        )}
      </div>
    </div>
  );
}
