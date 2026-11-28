import React, { useEffect, useRef, useState } from 'react';
import { useWorkbench } from '../store/useWorkbenchStore';

interface EquityPoint {
  date: string;
  strategyPct: number;
  hs300Pct: number | null;
}

interface EquityChartProps {
  points: EquityPoint[];
  height?: number;
  strategyLabel?: string;
}

/**
 * 极简清爽净值曲线图（去掉渐变发光填充，采用轻细坐标网格与清晰双曲线）
 */
export const EquityChart: React.FC<EquityChartProps> = ({
  points,
  height = 176,
  strategyLabel = '策略',
}) => {
  const { settings } = useWorkbench();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [width, setWidth] = useState(420);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateWidth = () => {
      const w = Math.floor(el.clientWidth);
      if (w > 120) setWidth(w);
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || points.length < 2) return;

    const w = Math.max(240, width);
    const h = height;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const isLight = settings.theme === 'light';
    const gridColor = isLight ? 'rgba(148, 163, 184, 0.2)' : 'rgba(148, 163, 184, 0.12)';
    const labelColor = isLight ? '#64748b' : '#7c8ba1';
    const lineColor = isLight ? '#0284c7' : '#38bdf8';

    const padL = 44;
    const padR = 10;
    const padT = 12;
    const padB = 20;
    const cw = w - padL - padR;
    const ch = h - padT - padB;

    const allVals = points.flatMap((p) => [p.strategyPct, p.hs300Pct ?? 0, 0]);
    const minV = Math.min(...allVals) - 1.2;
    const maxV = Math.max(...allVals) + 1.2;
    const toY = (v: number) => padT + ((maxV - v) / Math.max(0.01, maxV - minV)) * ch;
    const toX = (i: number) => padL + (i / (points.length - 1)) * cw;

    // 极轻水平网格
    ctx.strokeStyle = gridColor;
    ctx.lineWidth = 1;
    ctx.font = '10px JetBrains Mono, Consolas, monospace';
    ctx.fillStyle = labelColor;
    for (let g = 0; g <= 3; g++) {
      const v = maxV - ((maxV - minV) * g) / 3;
      const y = Math.round(toY(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(w - padR, y);
      ctx.stroke();
      ctx.fillText(`${v >= 0 ? '+' : ''}${v.toFixed(1)}%`, 2, y + 3);
    }

    // 0% 基准线
    const zeroY = Math.round(toY(0)) + 0.5;
    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.strokeStyle = isLight ? 'rgba(100, 116, 139, 0.35)' : 'rgba(148, 163, 184, 0.28)';
    ctx.beginPath();
    ctx.moveTo(padL, zeroY);
    ctx.lineTo(w - padR, zeroY);
    ctx.stroke();
    ctx.restore();

    // 沪深 300 基准细线
    ctx.beginPath();
    points.forEach((p, i) => {
      const x = toX(i);
      if (p.hs300Pct === null) return;
      const y = toY(p.hs300Pct);
      if (i === 0 || points[i - 1].hs300Pct === null) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = isLight ? '#94a3b8' : '#64748b';
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // 策略主线（干净利落，无渐变发光遮罩）
    ctx.beginPath();
    points.forEach((p, i) => {
      const x = toX(i);
      const y = toY(p.strategyPct);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = lineColor;
    ctx.lineWidth = 1.8;
    ctx.stroke();

    // 底部极简起止日期
    ctx.fillStyle = labelColor;
    ctx.fillText(points[0].date, padL, h - 5);
    const mid = points[Math.floor(points.length / 2)].date;
    ctx.fillText(mid, padL + cw / 2 - 28, h - 5);
    ctx.fillText(points[points.length - 1].date, w - padR - 62, h - 5);
  }, [points, height, width, settings.theme]);

  const last = points[points.length - 1];
  return (
    <div ref={containerRef} className="w-full">
      {points.length > 0 && <div className="mb-1.5 flex items-center gap-4 text-[11px] tabular-nums">
        <span className="flex items-center gap-1.5 font-medium text-cyan-300">
          <span className="h-[2px] w-3 bg-sky-400" />
          {strategyLabel} {last ? `${last.strategyPct >= 0 ? '+' : ''}${last.strategyPct}%` : '--'}
        </span>
        <span className="flex items-center gap-1.5 text-slate-400">
          <span className="h-[2px] w-3 bg-slate-500" />
          沪深300 {last?.hs300Pct != null ? `${last.hs300Pct >= 0 ? '+' : ''}${last.hs300Pct}%` : '--'}
        </span>
      </div>}
      {points.length < 2 ? (
        <div
          style={{ height }}
          className="flex items-center justify-center px-4 text-center text-xs leading-relaxed text-(--wd-muted)"
        >
          {last ? `已记录 ${last.date} 净值，下一交易日可查看走势` : '首次成交后显示净值走势'}
        </div>
      ) : (
        <canvas ref={canvasRef} style={{ width: '100%', height }} className="block" />
      )}
    </div>
  );
};
