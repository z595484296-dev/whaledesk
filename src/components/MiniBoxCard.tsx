import React, { useEffect, useRef, useState } from 'react';
import { useWorkbench } from '../store/useWorkbenchStore';
import type { AppSettings, StockInfo } from '../types';
import { formatPct, formatPrice, getDirectionHex, getDirectionTextClass } from '../utils/format';

interface MiniBoxCardProps {
  stock: StockInfo;
  boxUpper: number;
  boxLower: number;
  boxDays: number;
  distToBreakoutPct: number;
  isBreakout?: boolean;
  latestPrice: number | null;
  changePct: number | null;
  colorScheme: AppSettings['colorScheme'];
  onOpenStock: () => void;
}

/**
 * 极简形态缩略图网格单元格：以高清迷你 K 线 + 轻细箱体虚线为视觉中心，去掉内层嵌套盒子与多余装饰
 */
export const MiniBoxCard: React.FC<MiniBoxCardProps> = ({
  stock,
  boxUpper,
  boxLower,
  boxDays,
  distToBreakoutPct,
  isBreakout = distToBreakoutPct <= 0,
  latestPrice,
  changePct,
  colorScheme,
  onOpenStock,
}) => {
  const { settings } = useWorkbench();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [canvasWidth, setCanvasWidth] = useState(220);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const sync = () => {
      const w = Math.floor(el.clientWidth);
      if (w > 80) setCanvasWidth(w);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const w = canvasWidth;
    const h = 76;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const slice = stock.bars.slice(-55);
    const minP = Math.min(...slice.map((b) => b.low), boxLower) * 0.992;
    const maxP = Math.max(...slice.map((b) => b.high), boxUpper) * 1.008;
    const toY = (p: number) => 5 + ((maxP - p) / Math.max(0.01, maxP - minP)) * (h - 10);

    const yUp = toY(boxUpper);
    const yLow = toY(boxLower);

    // 极轻箱体底色（无厚重色块）
    ctx.fillStyle = settings.theme === 'light' ? 'rgba(2, 132, 199, 0.045)' : 'rgba(56, 189, 248, 0.055)';
    ctx.fillRect(0, yUp, w, Math.max(1, yLow - yUp));

    ctx.save();
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 0.9;
    ctx.strokeStyle = settings.theme === 'light' ? 'rgba(217, 119, 6, 0.65)' : 'rgba(245, 158, 11, 0.65)';
    ctx.beginPath();
    ctx.moveTo(0, yUp);
    ctx.lineTo(w, yUp);
    ctx.stroke();

    ctx.strokeStyle = settings.theme === 'light' ? 'rgba(2, 132, 199, 0.55)' : 'rgba(6, 182, 212, 0.55)';
    ctx.beginPath();
    ctx.moveTo(0, yLow);
    ctx.lineTo(w, yLow);
    ctx.stroke();
    ctx.restore();

    const step = w / Math.max(1, slice.length);
    const bw = Math.max(1.8, Math.min(4, step * 0.58));
    slice.forEach((b, idx) => {
      const x = idx * step + step / 2;
      const col = getDirectionHex(b.close >= b.open, colorScheme, settings.theme);
      ctx.strokeStyle = col;
      ctx.lineWidth = 0.9;
      ctx.beginPath();
      ctx.moveTo(x, toY(b.high));
      ctx.lineTo(x, toY(b.low));
      ctx.stroke();
      const top = Math.min(toY(b.open), toY(b.close));
      const bh = Math.max(1.2, Math.abs(toY(b.close) - toY(b.open)));
      ctx.fillStyle = col;
      ctx.fillRect(x - bw / 2, top, bw, bh);
    });
  }, [stock.bars, boxUpper, boxLower, colorScheme, canvasWidth, settings.theme]);

  const isNear = !isBreakout && distToBreakoutPct <= 2.2;

  return (
    <button
      type="button"
      onClick={onOpenStock}
      className="group flex flex-col bg-[#0e1624] p-3 text-left hover:bg-slate-800/35"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate text-[13px] font-semibold leading-tight text-slate-100 group-hover:text-cyan-300">
            {stock.name}
          </div>
          <div className="mt-0.5 text-[10.5px] leading-tight tabular-nums text-slate-500">{stock.code}</div>
        </div>
        <div className="shrink-0 text-right tabular-nums">
          <div className="text-[13px] font-semibold leading-tight text-slate-100">{formatPrice(latestPrice)}</div>
          <div className={`mt-0.5 text-[11px] font-medium leading-tight ${getDirectionTextClass(changePct, colorScheme)}`}>
            {formatPct(changePct)}
          </div>
        </div>
      </div>

      <div ref={wrapRef} className="my-2 w-full">
        <canvas ref={canvasRef} style={{ width: canvasWidth, height: 76 }} className="block" />
      </div>

      <div className="flex items-center justify-between gap-1 text-[11px] tabular-nums text-slate-400">
        <span className="truncate">
          {boxDays}日 {boxLower.toFixed(2)}–{boxUpper.toFixed(2)}
        </span>
        <span
          className={`shrink-0 ${
            isBreakout
              ? `font-semibold ${getDirectionTextClass(1, colorScheme)}`
              : isNear
                ? 'font-medium text-amber-300'
                : 'text-slate-500'
          }`}
        >
          {isBreakout ? '已突破' : `${distToBreakoutPct > 0 ? '+' : ''}${distToBreakoutPct.toFixed(1)}%`}
        </span>
      </div>
    </button>
  );
};
