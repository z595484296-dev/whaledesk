import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  aggregateBars,
  calcBOLL,
  calcKDJ,
  calcMA,
  calcMACD,
  convertPriceByAdjust,
} from '../engine/strategyEngine';
import type {
  AdjustMode,
  AppSettings,
  ChartPeriod,
  KlineAnnotation,
  MainOverlay,
  StockInfo,
  SubIndicator,
} from '../types';
import {
  formatAmountShort,
  formatPct,
  formatPrice,
  formatVolumeShort,
  getDirectionHex,
  getDirectionTextClass,
} from '../utils/format';

interface KlineChartProps {
  hourBars?: StockInfo['bars'];
  stock: StockInfo;
  period: ChartPeriod;
  adjustMode: AdjustMode;
  mainOverlays: MainOverlay[];
  subIndicator: SubIndicator;
  showAiLayer: boolean;
  annotations: KlineAnnotation[];
  colorScheme: AppSettings['colorScheme'];
  theme: AppSettings['theme'];
  locatedDate?: string | null;
  selectRangeMode: boolean;
  selectedRange?: { startDate: string; endDate: string; barsCount: number };
  onRangeSelected: (range: { startDate: string; endDate: string; barsCount: number } | undefined) => void;
  onUpdateBoxPrice: (annotationId: string, edge: 'upper' | 'lower', nextQfqPrice: number) => void;
}

/**
 * 鲸盘专业级高分 Canvas K 线与分时图组件
 * 完整支持：分时(带十字星悬浮读数)/日K/自然周K/月K/60m、前复权/不复权双向坐标换算、
 *          MA/BOLL、VOL/MACD/KDJ、独立 AI 标注图层（拖拽锁定 Y 轴防漂移 + 横坐标校验）、
 *          历史区间框选读屏联动（与平移互不干扰）、原生非被动滚轮缩放、停牌规范空态
 */
export const KlineChart: React.FC<KlineChartProps> = ({
  hourBars,
  stock,
  period,
  adjustMode,
  mainOverlays,
  subIndicator,
  showAiLayer,
  annotations,
  colorScheme,
  theme,
  locatedDate,
  selectRangeMode,
  selectedRange,
  onRangeSelected,
  onUpdateBoxPrice,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [size, setSize] = useState({ width: 820, height: 360 });
  const [visibleCount, setVisibleCount] = useState(76);
  const [offsetFromEnd, setOffsetFromEnd] = useState(0);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [hoverIntradayIdx, setHoverIntradayIdx] = useState<number | null>(null);
  const [hoverY, setHoverY] = useState<number | null>(null);
  const [hoverBoxEdge, setHoverBoxEdge] = useState<boolean>(false);

  const [dragBoxHandle, setDragBoxHandle] = useState<{
    annotationId: string;
    edge: 'upper' | 'lower';
    adjFactor: number;
  } | null>(null);
  // 拖拽箱体开始时锁存 Y 轴范围，彻底杜绝拖拽过程中的自缩放正反馈漂移！
  const dragAxisLockRef = useRef<{ minP: number; maxP: number; padTop: number; mainHeight: number } | null>(null);

  // 严格区分“正在框选拖拽中”与“已完成选中态”，彻底避免框选一次后平移拖拽卡死
  const [isBrushing, setIsBrushing] = useState(false);
  const [brushIndices, setBrushIndices] = useState<{ start: number; end: number } | null>(null);
  const [isPanning, setIsPanning] = useState(false);
  const panStartRef = useRef<{ x: number; startOffset: number }>({ x: 0, startOffset: 0 });

  useEffect(() => {
    setOffsetFromEnd(0);
    setBrushIndices(null);
    setIsBrushing(false);
    setHoverIdx(null);
    setHoverIntradayIdx(null);
    setVisibleCount(period === 'week' ? 36 : period === 'month' ? 18 : 76);
  }, [stock.code, period]);

  // 外部清空 selectedRange 时同步清掉高亮框
  useEffect(() => {
    if (!selectedRange && !isBrushing) {
      setBrushIndices(null);
    }
  }, [selectedRange, isBrushing]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const { width, height } = entry.contentRect;
        if (width > 100 && height > 100) {
          setSize({ width: Math.floor(width), height: Math.floor(height) });
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const hasRealHourBars = Array.isArray(hourBars) && hourBars.length > 0;
  const bars = useMemo(() => {
    if (period === '60m') return hasRealHourBars ? hourBars : [];
    return aggregateBars(stock.bars, period, adjustMode);
  }, [stock.bars, period, adjustMode, hasRealHourBars, hourBars]);

  const ma5 = useMemo(() => calcMA(bars, 5), [bars]);
  const ma20 = useMemo(() => calcMA(bars, 20), [bars]);
  const ma60 = useMemo(() => calcMA(bars, 60), [bars]);
  const boll = useMemo(() => calcBOLL(bars, 20), [bars]);
  const macd = useMemo(() => calcMACD(bars), [bars]);
  const kdj = useMemo(() => calcKDJ(bars), [bars]);

  const clampedVisibleCount = Math.max(12, Math.min(bars.length || 12, visibleCount));
  const maxOffset = Math.max(0, bars.length - clampedVisibleCount);
  const safeOffset = Math.max(0, Math.min(maxOffset, offsetFromEnd));
  const endIdx = Math.max(0, bars.length - 1 - safeOffset);
  const startIdx = Math.max(0, endIdx - clampedVisibleCount + 1);
  const visibleBars = useMemo(() => bars.slice(startIdx, endIdx + 1), [bars, startIdx, endIdx]);

  // 查找某日期在原始日线中的复权因子（截取前 10 位 YYYY-MM-DD，兼容 60m 时间戳，用于 qfq <-> none 双向换算）
  const getAdjFactorForDate = (dateStr?: string): number => {
    if (!dateStr) return 1;
    const dayKey = dateStr.slice(0, 10);
    const found = stock.bars.find((b) => b.date >= dayKey);
    return found?.adjFactor ?? 1;
  };

  // 将所有可见 AI 标注转换到当前复权坐标系
  const displayAnnotations = useMemo(() => {
    return annotations.map((ann) => {
      const refDate = ann.endDate ?? ann.date ?? ann.startDate;
      const factor = getAdjFactorForDate(refDate);
      return {
        ...ann,
        _adjFactor: factor,
        _upper:
          ann.upperPrice !== undefined
            ? convertPriceByAdjust(ann.upperPrice, factor, 'qfq', adjustMode)
            : undefined,
        _lower:
          ann.lowerPrice !== undefined
            ? convertPriceByAdjust(ann.lowerPrice, factor, 'qfq', adjustMode)
            : undefined,
        _price:
          ann.price !== undefined ? convertPriceByAdjust(ann.price, factor, 'qfq', adjustMode) : undefined,
      };
    });
  }, [annotations, adjustMode, stock.bars]);

  useEffect(() => {
    if (!locatedDate || period === 'intraday') return;
    const idx = bars.findIndex((b) => b.date.startsWith(locatedDate));
    if (idx < 0) return;
    const desiredEnd = Math.min(bars.length - 1, idx + Math.floor(clampedVisibleCount / 2));
    setOffsetFromEnd(Math.max(0, bars.length - 1 - desiredEnd));
  }, [locatedDate, bars, period, clampedVisibleCount]);

  // 原生非被动 wheel 监听：防止 React 合成事件 passive 报错并同步 clamp offsetFromEnd
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onNativeWheel = (e: WheelEvent) => {
      if (period === 'intraday') return;
      e.preventDefault();
      const delta = e.deltaY > 0 ? 8 : -8;
      setVisibleCount((prev) => {
        const next = Math.max(18, Math.min(Math.max(18, bars.length), prev + delta));
        setOffsetFromEnd((curOff) => Math.max(0, Math.min(Math.max(0, bars.length - next), curOff)));
        return next;
      });
    };
    canvas.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onNativeWheel);
  }, [period, bars.length]);

  // 监听 window mouseup，防止拖拽箱体或平移时鼠标移出画布丢失释放事件
  useEffect(() => {
    if (!dragBoxHandle && !isPanning && !isBrushing) return;
    const onWinUp = () => {
      if (dragBoxHandle) {
        setDragBoxHandle(null);
        dragAxisLockRef.current = null;
      }
      if (isPanning) setIsPanning(false);
      if (isBrushing) {
        setIsBrushing(false);
        setBrushIndices(null);
      }
    };
    window.addEventListener('mouseup', onWinUp);
    return () => window.removeEventListener('mouseup', onWinUp);
  }, [dragBoxHandle, isPanning, isBrushing]);

  // 计算主图与副图坐标映射
  const layout = useMemo(() => {
    const padLeft = 10;
    const padRight = 64;
    const padTop = 38;
    const mainHeight = Math.floor(size.height * 0.67);
    const subTop = mainHeight + 18;
    const subHeight = Math.max(48, size.height - subTop - 22);
    const chartW = Math.max(100, size.width - padLeft - padRight);

    let minP = Infinity;
    let maxP = -Infinity;

    if (dragBoxHandle && dragAxisLockRef.current) {
      minP = dragAxisLockRef.current.minP;
      maxP = dragAxisLockRef.current.maxP;
    } else if (period === 'intraday') {
      const prevC = stock.bars[stock.bars.length - 2]?.close ?? stock.bars[0]?.close ?? 10;
      for (const pt of stock.intraday) {
        minP = Math.min(minP, pt.price, pt.avgPrice);
        maxP = Math.max(maxP, pt.price, pt.avgPrice);
      }
      if (!Number.isFinite(minP)) {
        minP = prevC * 0.98;
        maxP = prevC * 1.02;
      }
      const spread = Math.max(Math.abs(maxP - prevC), Math.abs(prevC - minP), prevC * 0.015);
      minP = prevC - spread * 1.15;
      maxP = prevC + spread * 1.15;
    } else {
      for (let i = startIdx; i <= endIdx; i++) {
        const b = bars[i];
        if (!b) continue;
        minP = Math.min(minP, b.low);
        maxP = Math.max(maxP, b.high);
        if (mainOverlays.includes('BOLL')) {
          if (boll.upper[i] !== null) maxP = Math.max(maxP, boll.upper[i]!);
          if (boll.lower[i] !== null) minP = Math.min(minP, boll.lower[i]!);
        }
      }
      if (showAiLayer && visibleBars.length > 0) {
        const firstDate = visibleBars[0].date;
        const lastDate = visibleBars[visibleBars.length - 1].date;
        for (const ann of displayAnnotations) {
          if (ann.kind === 'box') {
            if (ann.endDate && ann.endDate < firstDate) continue;
            if (ann.startDate && ann.startDate > lastDate) continue;
            if (ann._upper !== undefined) maxP = Math.max(maxP, ann._upper);
            if (ann._lower !== undefined) minP = Math.min(minP, ann._lower);
          } else if (ann._price !== undefined && (!ann.date || (ann.date >= firstDate && ann.date <= lastDate))) {
            maxP = Math.max(maxP, ann._price);
            minP = Math.min(minP, ann._price);
          }
        }
      }
      if (!Number.isFinite(minP) || !Number.isFinite(maxP) || minP === maxP) {
        minP = 1;
        maxP = 10;
      }
      const pad = (maxP - minP) * 0.1;
      minP = Math.max(0.01, minP - pad);
      maxP += pad;
    }

    const priceToY = (p: number) => padTop + ((maxP - p) / Math.max(0.0001, maxP - minP)) * (mainHeight - padTop);
    const yToPrice = (y: number) => {
      const clampedY = Math.max(padTop, Math.min(mainHeight, y));
      return Math.max(0.01, maxP - ((clampedY - padTop) / Math.max(1, mainHeight - padTop)) * (maxP - minP));
    };

    return { padLeft, padRight, padTop, mainHeight, subTop, subHeight, chartW, minP, maxP, priceToY, yToPrice };
  }, [
    size,
    period,
    stock.intraday,
    stock.bars,
    startIdx,
    endIdx,
    bars,
    visibleBars,
    mainOverlays,
    boll,
    showAiLayer,
    displayAnnotations,
    dragBoxHandle,
  ]);

  // 计算可见箱体的屏幕水平区间 [x1, x2]，绘制与拖拽命中判定共享同一坐标计算
  const getBoxGeometry = (ann: (typeof displayAnnotations)[number]) => {
    const count = visibleBars.length;
    if (count === 0 || ann.kind !== 'box' || ann._upper === undefined || ann._lower === undefined) return null;
    const firstDate = visibleBars[0].date;
    const lastDate = visibleBars[count - 1].date;
    if (ann.endDate && ann.endDate < firstDate) return null;
    if (ann.startDate && ann.startDate > lastDate) return null;

    const stepX = layout.chartW / count;
    const idxToX = (localIdx: number) => layout.padLeft + localIdx * stepX + stepX / 2;

    let x1 = layout.padLeft + 4;
    let x2 = layout.padLeft + layout.chartW - 4;
    if (ann.startDate && ann.startDate >= firstDate) {
      const localS = visibleBars.findIndex((b) => b.date >= ann.startDate!);
      if (localS >= 0) x1 = idxToX(localS) - stepX / 2;
    }
    if (ann.endDate && ann.endDate <= lastDate) {
      for (let k = count - 1; k >= 0; k--) {
        if (visibleBars[k].date <= ann.endDate) {
          x2 = idxToX(k) + stepX / 2;
          break;
        }
      }
    }
    const yUp = layout.priceToY(ann._upper);
    const yLow = layout.priceToY(ann._lower);
    return {
      x1,
      x2: Math.max(x1 + 24, x2),
      yUp,
      yLow,
      upper: ann._upper,
      lower: ann._lower,
    };
  };

  // 主 Canvas 渲染
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.floor(size.width * dpr);
    const targetH = Math.floor(size.height * dpr);
    if (canvas.width !== targetW) canvas.width = targetW;
    if (canvas.height !== targetH) canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.width, size.height);

    const isLight = theme === 'light';
    const bg = isLight ? '#ffffff' : '#0b0f16';
    const gridColor = isLight ? 'rgba(148,163,184,0.16)' : 'rgba(148,163,184,0.09)';
    const textColor = isLight ? '#64748b' : '#7c8ba1';

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, size.width, size.height);

    const { padLeft, padTop, mainHeight, subTop, subHeight, chartW, minP, maxP, priceToY } = layout;

    let emptyMessage = '';
    if (period === '60m' && !hasRealHourBars) emptyMessage = '暂无真实 60 分钟 K 线数据，可切换日 K 查看';
    if (period === 'intraday' && (stock.isSuspendedToday || stock.intraday.length === 0)) {
      emptyMessage = stock.isSuspendedToday ? '今日停牌，暂无分时行情与成交量数据' : '暂无实时分时数据，可切换日 K 查看';
    }
    if (emptyMessage) {
      ctx.fillStyle = textColor;
      ctx.font = '600 13px PingFang SC, Microsoft YaHei, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`${stock.name}（${stock.code}）${emptyMessage}`, size.width / 2, size.height / 2);
      ctx.textAlign = 'start';
      return;
    }

    // 水平价格网格线与右侧价格刻度
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.font = '11px JetBrains Mono, Consolas, monospace';
    ctx.fillStyle = textColor;
    for (let g = 0; g <= 4; g++) {
      const p = maxP - ((maxP - minP) * g) / 4;
      const y = Math.round(priceToY(p)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + chartW, y);
      ctx.stroke();
      ctx.fillText(p.toFixed(2), padLeft + chartW + 6, y + 4);
    }

    ctx.beginPath();
    ctx.moveTo(padLeft, subTop - 6);
    ctx.lineTo(padLeft + chartW, subTop - 6);
    ctx.stroke();

    // ==================== 分时图分支（支持十字星交互） ====================
    if (period === 'intraday') {
      const pts = stock.intraday;
      if (pts.length > 1) {
        const prevC = stock.bars[stock.bars.length - 2]?.close ?? pts[0].price;
        const refY = priceToY(prevC);
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(148,163,184,0.5)';
        ctx.beginPath();
        ctx.moveTo(padLeft, refY);
        ctx.lineTo(padLeft + chartW, refY);
        ctx.stroke();
        ctx.restore();

        const stepX = chartW / Math.max(1, pts.length - 1);
        ctx.beginPath();
        pts.forEach((pt, i) => {
          const x = padLeft + i * stepX;
          const y = priceToY(pt.price);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.strokeStyle = isLight ? '#0284c7' : '#38bdf8';
        ctx.lineWidth = 1.6;
        ctx.stroke();

        ctx.beginPath();
        pts.forEach((pt, i) => {
          const x = padLeft + i * stepX;
          const y = priceToY(pt.avgPrice);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.strokeStyle = '#f59e0b';
        ctx.lineWidth = 1.25;
        ctx.stroke();

        const maxV = Math.max(...pts.map((p) => p.volume), 1);
        pts.forEach((pt, i) => {
          const x = padLeft + i * stepX;
          const h = (pt.volume / maxV) * subHeight;
          const prevP = i === 0 ? prevC : pts[i - 1].price;
          ctx.fillStyle = getDirectionHex(pt.price >= prevP, colorScheme, theme);
          ctx.fillRect(x - 2, subTop + subHeight - h, 4, h);
        });

        // 分时十字星交互
        if (hoverIntradayIdx !== null && pts[hoverIntradayIdx]) {
          const pt = pts[hoverIntradayIdx];
          const cx = padLeft + hoverIntradayIdx * stepX;
          const cy = priceToY(pt.price);
          ctx.save();
          ctx.setLineDash([3, 3]);
          ctx.strokeStyle = isLight ? 'rgba(15,23,42,0.45)' : 'rgba(226,232,240,0.45)';
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(cx, padTop);
          ctx.lineTo(cx, subTop + subHeight);
          ctx.moveTo(padLeft, cy);
          ctx.lineTo(padLeft + chartW, cy);
          ctx.stroke();
          ctx.restore();

          ctx.fillStyle = isLight ? '#0284c7' : '#38bdf8';
          ctx.beginPath();
          ctx.arc(cx, cy, 3.5, 0, Math.PI * 2);
          ctx.fill();

          // 右侧价格浮标
          ctx.fillStyle = '#0284c7';
          ctx.fillRect(padLeft + chartW + 2, cy - 9, 58, 18);
          ctx.fillStyle = '#ffffff';
          ctx.fillText(pt.price.toFixed(2), padLeft + chartW + 6, cy + 4);
        }

        ctx.fillStyle = textColor;
        ['09:30', '10:30', '11:30/13:00', '14:00', '15:00'].forEach((lbl, idx) => {
          const x = padLeft + (chartW * idx) / 4;
          ctx.fillText(lbl, idx === 4 ? x - 34 : x, size.height - 6);
        });
      }
      return;
    }

    // ==================== K 线分支 ====================
    const count = visibleBars.length;
    if (count === 0) return;
    const stepX = chartW / count;
    const barW = Math.max(2.5, Math.min(13, stepX * 0.68));
    const idxToX = (localIdx: number) => padLeft + localIdx * stepX + stepX / 2;

    // 鼠标框选高亮带（优先展示拖拽中索引，否则按 selectedRange 日期派生，平移缩放完全同步不错位！）
    let hlS = -1;
    let hlE = -1;
    if (isBrushing && brushIndices) {
      hlS = Math.min(brushIndices.start, brushIndices.end);
      hlE = Math.max(brushIndices.start, brushIndices.end);
    } else if (selectedRange) {
      const sIdx = visibleBars.findIndex((b) => b.date >= selectedRange.startDate);
      let eIdx = -1;
      for (let k = count - 1; k >= 0; k--) {
        if (visibleBars[k].date <= selectedRange.endDate) {
          eIdx = k;
          break;
        }
      }
      if (sIdx >= 0 && eIdx >= sIdx) {
        hlS = sIdx;
        hlE = eIdx;
      }
    }
    if (hlS >= 0 && hlE >= hlS) {
      const x1 = idxToX(hlS) - stepX / 2;
      const x2 = idxToX(hlE) + stepX / 2;
      ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
      ctx.fillRect(x1, padTop, x2 - x1, mainHeight - padTop);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.6)';
      ctx.strokeRect(x1, padTop, x2 - x1, mainHeight - padTop);
    }

    // BOLL 布林带
    if (mainOverlays.includes('BOLL')) {
      const drawLine = (arr: (number | null)[], color: string, dash: number[] = []) => {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.1;
        ctx.setLineDash(dash);
        ctx.beginPath();
        let started = false;
        for (let i = 0; i < count; i++) {
          const v = arr[startIdx + i];
          if (v === null) continue;
          const x = idxToX(i);
          const y = priceToY(v);
          if (!started) {
            ctx.moveTo(x, y);
            started = true;
          } else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      };
      drawLine(boll.upper, 'rgba(168,85,247,0.75)', [3, 3]);
      drawLine(boll.mid, 'rgba(245,158,11,0.7)');
      drawLine(boll.lower, 'rgba(168,85,247,0.75)', [3, 3]);
    }

    // K 线实体与影线（停牌日画灰横杠，不画假红绿柱）
    for (let i = 0; i < count; i++) {
      const b = visibleBars[i];
      const x = idxToX(i);
      const isUp = b.close >= b.open;
      const col = b.isSuspended ? '#64748b' : getDirectionHex(isUp, colorScheme, theme);
      const yOpen = priceToY(b.open);
      const yClose = priceToY(b.close);
      const yHigh = priceToY(b.high);
      const yLow = priceToY(b.low);

      if (locatedDate && b.date.startsWith(locatedDate)) {
        ctx.fillStyle = 'rgba(245, 158, 11, 0.22)';
        ctx.fillRect(x - stepX / 2, padTop, stepX, mainHeight - padTop);
      }

      ctx.strokeStyle = col;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(x, yHigh);
      ctx.lineTo(x, yLow);
      ctx.stroke();

      const bodyTop = Math.min(yOpen, yClose);
      const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));
      ctx.fillStyle = col;
      ctx.fillRect(x - barW / 2, bodyTop, barW, bodyH);
    }

    // MA 均线
    if (mainOverlays.includes('MA')) {
      const drawMA = (arr: (number | null)[], color: string) => {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.15;
        ctx.beginPath();
        let started = false;
        for (let i = 0; i < count; i++) {
          const v = arr[startIdx + i];
          if (v === null) continue;
          const x = idxToX(i);
          const y = priceToY(v);
          if (!started) {
            ctx.moveTo(x, y);
            started = true;
          } else ctx.lineTo(x, y);
        }
        ctx.stroke();
      };
      drawMA(ma5, '#0284c7');
      drawMA(ma20, '#f59e0b');
      drawMA(ma60, '#a855f7');
    }

    // ==================== 独立 AI 标注图层（边界夹紧防越界，滚出视窗自动跳过） ====================
    if (showAiLayer && displayAnnotations.length > 0) {
      for (const ann of displayAnnotations) {
        if (ann.kind === 'box') {
          const geom = getBoxGeometry(ann);
          if (!geom) continue;
          const { x1, x2, yUp, yLow, upper, lower } = geom;
          const boxW = x2 - x1;

          ctx.fillStyle = isLight ? 'rgba(2, 132, 199, 0.045)' : 'rgba(56, 189, 248, 0.055)';
          ctx.fillRect(x1, yUp, boxW, Math.max(2, yLow - yUp));

          ctx.save();
          ctx.setLineDash([4, 4]);
          ctx.strokeStyle = isLight ? 'rgba(217, 119, 6, 0.78)' : 'rgba(245, 158, 11, 0.78)';
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.moveTo(x1, yUp);
          ctx.lineTo(x2, yUp);
          ctx.stroke();

          ctx.strokeStyle = isLight ? 'rgba(2, 132, 199, 0.72)' : 'rgba(6, 182, 212, 0.72)';
          ctx.beginPath();
          ctx.moveTo(x1, yLow);
          ctx.lineTo(x2, yLow);
          ctx.stroke();
          ctx.restore();

          // 极简拖拽把手点
          ctx.fillStyle = '#f59e0b';
          ctx.beginPath();
          ctx.arc(x1 + boxW / 2, yUp, 3.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#06b6d4';
          ctx.beginPath();
          ctx.arc(x1 + boxW / 2, yLow, 3.5, 0, Math.PI * 2);
          ctx.fill();

          // 清爽轻徽章文字
          ctx.font = '500 10.5px PingFang SC, Microsoft YaHei, sans-serif';
          const upLabel = `上沿 ${upper.toFixed(2)}`;
          const upW = ctx.measureText(upLabel).width + 10;
          const upX = Math.max(padLeft + 2, Math.min(padLeft + chartW - upW - 2, x1 + 4));
          const upY = Math.max(padTop + 2, yUp - 17);
          ctx.fillStyle = isLight ? 'rgba(254, 243, 199, 0.94)' : 'rgba(245, 158, 11, 0.85)';
          ctx.fillRect(upX, upY, upW, 15);
          ctx.fillStyle = isLight ? '#92400e' : '#090d14';
          ctx.fillText(upLabel, upX + 5, upY + 11);

          const lowLabel = `下沿 ${lower.toFixed(2)} · 振幅 ${ann.amplitudePct ?? '--'}%`;
          const lowW = ctx.measureText(lowLabel).width + 10;
          const lowX = Math.max(padLeft + 2, Math.min(padLeft + chartW - lowW - 2, x1 + 4));
          const lowY = Math.min(mainHeight - 17, yLow + 3);
          ctx.fillStyle = isLight ? 'rgba(224, 242, 254, 0.94)' : 'rgba(6, 182, 212, 0.85)';
          ctx.fillRect(lowX, lowY, lowW, 15);
          ctx.fillStyle = isLight ? '#075985' : '#090d14';
          ctx.fillText(lowLabel, lowX + 5, lowY + 11);
        } else if (ann.kind === 'marker' && ann.date && ann._price !== undefined) {
          const localIdx = visibleBars.findIndex((b) => b.date.startsWith(ann.date!));
          if (localIdx >= 0) {
            const x = idxToX(localIdx);
            const y = Math.max(padTop + 24, priceToY(ann._price) - 10);
            const badgeColor =
              ann.markerRole === 'breakout' || ann.markerRole === 'buy'
                ? getDirectionHex(true, colorScheme, theme)
                : ann.markerRole === 'stop'
                  ? getDirectionHex(false, colorScheme, theme)
                  : '#38bdf8';

            ctx.fillStyle = badgeColor;
            ctx.beginPath();
            ctx.moveTo(x, y + 6);
            ctx.lineTo(x - 5, y - 2);
            ctx.lineTo(x + 5, y - 2);
            ctx.closePath();
            ctx.fill();

            ctx.font = '600 11px PingFang SC, Microsoft YaHei, sans-serif';
            const tw = ctx.measureText(ann.label).width + 10;
            const bx = Math.max(padLeft + 2, Math.min(padLeft + chartW - tw - 2, x - tw / 2));
            const by = Math.max(padTop + 2, y - 21);
            ctx.fillStyle = badgeColor;
            ctx.fillRect(bx, by, tw, 17);
            ctx.fillStyle = '#ffffff';
            ctx.fillText(ann.label, bx + 5, by + 12);
          }
        }
      }
    }

    // ==================== 副图（VOL / MACD / KDJ） ====================
    ctx.font = '10px JetBrains Mono, Consolas, monospace';
    ctx.fillStyle = textColor;
    ctx.fillText(subIndicator, padLeft + 2, subTop + 8);

    if (subIndicator === 'VOL') {
      const maxV = Math.max(...visibleBars.map((b) => b.volume), 1);
      for (let i = 0; i < count; i++) {
        const b = visibleBars[i];
        if (b.isSuspended || b.volume <= 0) continue;
        const x = idxToX(i);
        const h = (b.volume / maxV) * (subHeight - 10);
        ctx.fillStyle = getDirectionHex(b.close >= b.open, colorScheme, theme);
        ctx.fillRect(x - barW / 2, subTop + subHeight - h, barW, h);
      }
    } else if (subIndicator === 'MACD') {
      const sliceDif = macd.dif.slice(startIdx, endIdx + 1);
      const sliceDea = macd.dea.slice(startIdx, endIdx + 1);
      const sliceHist = macd.hist.slice(startIdx, endIdx + 1);
      const maxAbs = Math.max(0.05, ...sliceDif.map(Math.abs), ...sliceDea.map(Math.abs), ...sliceHist.map(Math.abs));
      const toSubY = (v: number) => subTop + subHeight / 2 - (v / maxAbs) * (subHeight / 2 - 6);
      const zeroY = toSubY(0);

      for (let i = 0; i < count; i++) {
        const hv = sliceHist[i];
        const x = idxToX(i);
        const y = toSubY(hv);
        ctx.fillStyle = getDirectionHex(hv >= 0, colorScheme, theme);
        ctx.fillRect(x - Math.max(1.5, barW * 0.45), Math.min(y, zeroY), Math.max(2, barW * 0.9), Math.max(1, Math.abs(y - zeroY)));
      }
      const drawSubLine = (arr: number[], color: string) => {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        arr.forEach((v, i) => {
          const x = idxToX(i);
          const y = toSubY(v);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
      };
      drawSubLine(sliceDif, '#38bdf8');
      drawSubLine(sliceDea, '#f59e0b');
    } else if (subIndicator === 'KDJ') {
      const sliceK = kdj.k.slice(startIdx, endIdx + 1);
      const sliceD = kdj.d.slice(startIdx, endIdx + 1);
      const sliceJ = kdj.j.slice(startIdx, endIdx + 1);
      const toSubY = (v: number) => subTop + ((110 - Math.max(-10, Math.min(110, v))) / 120) * subHeight;
      const drawSubLine = (arr: number[], color: string) => {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.1;
        ctx.beginPath();
        arr.forEach((v, i) => {
          const x = idxToX(i);
          const y = toSubY(v);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
      };
      drawSubLine(sliceK, '#38bdf8');
      drawSubLine(sliceD, '#f59e0b');
      drawSubLine(sliceJ, '#a855f7');
    }

    // 底部日期刻度
    ctx.fillStyle = textColor;
    ctx.font = '10px JetBrains Mono, Consolas, monospace';
    const ticks = [0, Math.floor(count / 3), Math.floor((count * 2) / 3), count - 1];
    ticks.forEach((idx, ti) => {
      const b = visibleBars[idx];
      if (!b) return;
      const x = idxToX(idx);
      const lbl = b.date.length > 10 ? b.date.slice(5) : b.date;
      ctx.fillText(lbl, ti === ticks.length - 1 ? Math.max(padLeft, x - 56) : Math.max(padLeft, x - 26), size.height - 5);
    });

    // K 线十字星
    if (hoverIdx !== null && visibleBars[hoverIdx]) {
      const cx = idxToX(hoverIdx);
      const cy = hoverY !== null ? Math.max(padTop, Math.min(mainHeight, hoverY)) : priceToY(visibleBars[hoverIdx].close);
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = isLight ? 'rgba(15,23,42,0.4)' : 'rgba(226,232,240,0.4)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx, padTop);
      ctx.lineTo(cx, subTop + subHeight);
      ctx.moveTo(padLeft, cy);
      ctx.lineTo(padLeft + chartW, cy);
      ctx.stroke();
      ctx.restore();

      const hoverPrice = layout.yToPrice(cy);
      ctx.fillStyle = '#0284c7';
      ctx.fillRect(padLeft + chartW + 2, cy - 9, 58, 18);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(hoverPrice.toFixed(2), padLeft + chartW + 6, cy + 4);
    }
  }, [
    size,
    period,
    stock.intraday,
    stock.bars,
    stock.isSuspendedToday,
    hasRealHourBars,
    stock.name,
    stock.code,
    visibleBars,
    startIdx,
    endIdx,
    layout,
    mainOverlays,
    subIndicator,
    showAiLayer,
    displayAnnotations,
    theme,
    ma5,
    ma20,
    ma60,
    boll,
    macd,
    kdj,
    colorScheme,
    hoverIdx,
    hoverIntradayIdx,
    hoverY,
    locatedDate,
    isBrushing,
    brushIndices,
    selectedRange,
  ]);

  const getLocalIdxFromX = (clientX: number): number => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || visibleBars.length === 0) return 0;
    const relX = clientX - rect.left - layout.padLeft;
    const idx = Math.floor((relX / layout.chartW) * visibleBars.length);
    return Math.max(0, Math.min(visibleBars.length - 1, idx));
  };

  const hitTestBoxHandle = (mx: number, my: number) => {
    if (!showAiLayer || period === 'intraday') return null;
    for (const ann of displayAnnotations) {
      if (ann.kind !== 'box') continue;
      const geom = getBoxGeometry(ann);
      if (!geom) continue;
      // 严格校验横坐标落在箱体区间内（含少量把手容差），防止平移时误抓箱体！
      if (mx < geom.x1 - 6 || mx > geom.x2 + 6) continue;
      if (Math.abs(my - geom.yUp) <= 9) {
        return { annotationId: ann.id, edge: 'upper' as const, adjFactor: ann._adjFactor };
      }
      if (Math.abs(my - geom.yLow) <= 9) {
        return { annotationId: ann.id, edge: 'lower' as const, adjFactor: ann._adjFactor };
      }
    }
    return null;
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (period === 'intraday') return;
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;

    // 1. 优先检测 AI 箱体把手，并锁存当前 Y 轴范围彻底杜绝拖拽漂移震荡
    const hit = hitTestBoxHandle(mx, my);
    if (hit) {
      dragAxisLockRef.current = {
        minP: layout.minP,
        maxP: layout.maxP,
        padTop: layout.padTop,
        mainHeight: layout.mainHeight,
      };
      setDragBoxHandle(hit);
      return;
    }

    // 2. 框选历史区间模式（或按住 Shift 拖动）
    if (selectRangeMode || e.shiftKey) {
      const idx = getLocalIdxFromX(e.clientX);
      setIsBrushing(true);
      setBrushIndices({ start: idx, end: idx });
      return;
    }

    // 3. 普通拖拽平移 K 线（彻底不受已完成的框选干扰！）
    setIsPanning(true);
    panStartRef.current = { x: e.clientX, startOffset: safeOffset };
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const my = e.clientY - rect.top;
    setHoverY(my);

    if (period === 'intraday') {
      if (stock.intraday.length > 1) {
        const relX = mx - layout.padLeft;
        const idx = Math.round((relX / layout.chartW) * (stock.intraday.length - 1));
        setHoverIntradayIdx(Math.max(0, Math.min(stock.intraday.length - 1, idx)));
      }
      return;
    }

    const idx = getLocalIdxFromX(e.clientX);
    setHoverIdx(idx);

    if (dragBoxHandle && dragAxisLockRef.current) {
      const lock = dragAxisLockRef.current;
      const clampedY = Math.max(lock.padTop, Math.min(lock.mainHeight, my));
      const displayPrice = Math.max(
        0.01,
        lock.maxP - ((clampedY - lock.padTop) / Math.max(1, lock.mainHeight - lock.padTop)) * (lock.maxP - lock.minP),
      );
      // 将当前复权视图下的拖拽价格无损换算回规范的 qfq 基准价写入 store
      const canonicalQfqPrice = convertPriceByAdjust(displayPrice, dragBoxHandle.adjFactor, adjustMode, 'qfq');
      onUpdateBoxPrice(dragBoxHandle.annotationId, dragBoxHandle.edge, canonicalQfqPrice);
      return;
    }

    if (isBrushing && e.buttons === 1) {
      setBrushIndices((prev) => (prev ? { ...prev, end: idx } : null));
      return;
    }

    if (isPanning && e.buttons === 1) {
      const dx = e.clientX - panStartRef.current.x;
      const barsDelta = Math.round((dx / layout.chartW) * clampedVisibleCount);
      setOffsetFromEnd(Math.max(0, Math.min(maxOffset, panStartRef.current.startOffset + barsDelta)));
      return;
    }

    setHoverBoxEdge(Boolean(hitTestBoxHandle(mx, my)));
  };

  const handleMouseUp = () => {
    if (dragBoxHandle) {
      setDragBoxHandle(null);
      dragAxisLockRef.current = null;
      return;
    }
    if (isBrushing && brushIndices) {
      setIsBrushing(false);
      const s = Math.min(brushIndices.start, brushIndices.end);
      const e = Math.max(brushIndices.start, brushIndices.end);
      if (e - s >= 2 && visibleBars[s] && visibleBars[e]) {
        onRangeSelected({
          startDate: visibleBars[s].date,
          endDate: visibleBars[e].date,
          barsCount: e - s + 1,
        });
      }
      setBrushIndices(null);
      return;
    }
    setIsPanning(false);
  };

  const activeBar =
    period === 'intraday'
      ? null
      : hoverIdx !== null && visibleBars[hoverIdx]
        ? visibleBars[hoverIdx]
        : visibleBars[visibleBars.length - 1];

  const activeGlobalIdx = activeBar ? startIdx + (hoverIdx ?? visibleBars.length - 1) : -1;
  const prevBarClose = activeGlobalIdx > 0 ? bars[activeGlobalIdx - 1]?.close : null;
  const activeChangePct =
    activeBar && !activeBar.isSuspended && prevBarClose
      ? Number(((activeBar.close / prevBarClose - 1) * 100).toFixed(2))
      : null;

  const activeIntradayPt =
    period === 'intraday' && !stock.isSuspendedToday && stock.intraday.length > 0
      ? stock.intraday[hoverIntradayIdx ?? stock.intraday.length - 1]
      : null;
  const intradayPrevClose = stock.bars[stock.bars.length - 2]?.close ?? activeIntradayPt?.price ?? 1;
  const intradayChangePct = activeIntradayPt
    ? Number((((activeIntradayPt.price - intradayPrevClose) / Math.max(0.01, intradayPrevClose)) * 100).toFixed(2))
    : null;

  const isLight = theme === 'light';
  const cursorClass =
    dragBoxHandle || hoverBoxEdge
      ? 'cursor-ns-resize'
      : selectRangeMode
        ? 'cursor-crosshair'
        : isPanning
          ? 'cursor-grabbing'
          : 'cursor-grab';

  return (
    <div ref={containerRef} className="relative h-full w-full select-none overflow-hidden rounded-lg">
      {/* 顶部实时悬浮 OHLCV / 分时信息栏（严格单行、遵循红绿配色与浅色主题） */}
      {activeBar && (
        <div className="pointer-events-none absolute top-1 right-16 left-2 z-10 flex items-center gap-x-2.5 overflow-hidden whitespace-nowrap text-[11px] tabular-nums">
          <span className={`font-semibold ${isLight ? 'text-slate-700' : 'text-slate-200'}`}>{activeBar.date}</span>
          {activeBar.isSuspended ? (
            <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-400">当日停牌 --</span>
          ) : (
            <>
              <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>
                开 <b className={isLight ? 'text-slate-800' : 'text-slate-200'}>{formatPrice(activeBar.open)}</b>
              </span>
              <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>
                高 <b className={isLight ? 'text-slate-800' : 'text-slate-200'}>{formatPrice(activeBar.high)}</b>
              </span>
              <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>
                低 <b className={isLight ? 'text-slate-800' : 'text-slate-200'}>{formatPrice(activeBar.low)}</b>
              </span>
              <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>
                收 <b className={isLight ? 'text-slate-800' : 'text-slate-200'}>{formatPrice(activeBar.close)}</b>
              </span>
              <span className={`font-semibold ${getDirectionTextClass(activeChangePct, colorScheme)}`}>
                {formatPct(activeChangePct)}
              </span>
              <span className={isLight ? 'text-slate-500' : 'text-slate-400'} title={`精确成交量：${activeBar.volume.toLocaleString()} 股`}>
                量 {formatVolumeShort(activeBar.volume)}
              </span>
              <span className={`hidden sm:inline ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
                额 {formatAmountShort(activeBar.amount)}
              </span>
              {mainOverlays.includes('MA') && activeGlobalIdx >= 0 && (
                <span className="hidden items-center gap-1.5 lg:inline-flex">
                  <span className="text-sky-500">M5:{ma5[activeGlobalIdx] ?? '--'}</span>
                  <span className="text-amber-500">M20:{ma20[activeGlobalIdx] ?? '--'}</span>
                  <span className="text-purple-500">M60:{ma60[activeGlobalIdx] ?? '--'}</span>
                </span>
              )}
            </>
          )}
        </div>
      )}

      {activeIntradayPt && (
        <div className="pointer-events-none absolute top-1 right-16 left-2 z-10 flex items-center gap-x-3 overflow-hidden whitespace-nowrap text-[11px] tabular-nums">
          <span className={`font-semibold ${isLight ? 'text-slate-700' : 'text-slate-200'}`}>
            分时 {activeIntradayPt.time}
          </span>
          <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>
            价 <b className={isLight ? 'text-slate-800' : 'text-slate-200'}>{formatPrice(activeIntradayPt.price)}</b>
          </span>
          <span className="text-amber-500">均 {formatPrice(activeIntradayPt.avgPrice)}</span>
          <span className={`font-semibold ${getDirectionTextClass(intradayChangePct, colorScheme)}`}>
            {formatPct(intradayChangePct)}
          </span>
          <span className={isLight ? 'text-slate-500' : 'text-slate-400'}>
            量 {formatVolumeShort(activeIntradayPt.volume)}
          </span>
        </div>
      )}

      <canvas
        ref={canvasRef}
        style={{ width: size.width, height: size.height }}
        className={`block ${cursorClass}`}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={() => {
          setHoverIdx(null);
          setHoverIntradayIdx(null);
          setHoverY(null);
          setHoverBoxEdge(false);
        }}
      />
    </div>
  );
};
