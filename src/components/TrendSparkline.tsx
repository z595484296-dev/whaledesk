import { useEffect, useRef } from 'react';
import { MA } from '../engine/dailyFormula';
import type { AppSettings, KlineBar } from '../types';
import { getDirectionHex } from '../utils/format';

type Palette = Pick<AppSettings, 'colorScheme' | 'theme'>;

/** 核心指数的收盘走势，虚线标记首日点位，圆点标记最新收盘。 */
export function IndexTrendSparkline({ points, isUp, colorScheme, theme }: Palette & {
  points?: number[];
  isUp: boolean;
}) {
  const frame = 'h-[34px] w-[92px] max-w-full';
  if (!points || points.length < 2) {
    return (
      <svg viewBox="0 0 92 34" className={frame} role="img" aria-label="暂无走势">
        <path d="M2 17H20 M72 17H90" stroke="var(--wd-muted)" opacity=".4" strokeDasharray="2 3" />
        <text x="46" y="20.5" textAnchor="middle" fontSize="10" fill="var(--wd-muted)">暂无走势</text>
      </svg>
    );
  }
  const min = Math.min(...points);
  const max = Math.max(...points);
  const y = (value: number) => max === min ? 17 : 30 - (value - min) / (max - min) * 26;
  const line = points.map((p, i) => `${3 + 86 * i / (points.length - 1)},${y(p)}`).join(' ');
  const color = getDirectionHex(isUp, colorScheme, theme);
  return (
    <svg viewBox="0 0 92 34" className={frame} role="img" aria-label={`近 ${points.length} 个交易日收盘走势`}>
      <line x1="3" x2="89" y1={y(points[0])} y2={y(points[0])} stroke="var(--wd-muted)" opacity=".45" strokeDasharray="2 3" />
      <polyline points={line} fill="none" stroke={color} strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx="89" cy={y(points[points.length - 1])} r="2" fill={color} />
    </svg>
  );
}

/** 展示最近四十根日 K，均线计算包含可视区之前的十九根日 K。 */
export function StockTrendMiniChart({ bars, suspended, boxUpper, boxLower, colorScheme, theme }: Palette & {
  bars: KlineBar[];
  suspended: boolean;
  boxUpper?: number;
  boxLower?: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || suspended || bars.length < 2) return;
    const visible = bars.slice(-40);
    const averages = MA(bars.slice(-59).map(bar => bar.close), 20).slice(-visible.length);
    const levels = boxUpper !== undefined && boxLower !== undefined ? [boxUpper, boxLower] : [];
    const values = [...levels, ...averages.filter((v): v is number => v !== null)];
    const min = Math.min(...visible.map(bar => bar.low), ...values);
    const max = Math.max(...visible.map(bar => bar.high), ...values);
    const height = 68;
    const y = (price: number) => max === min ? height / 2 : 4 + (max - price) / (max - min) * (height - 8);
    const direction = (up: boolean) => getDirectionHex(up, colorScheme, theme);

    function draw() {
      if (!canvas) return;
      const width = canvas.getBoundingClientRect().width;
      if (width <= 0) return;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.round(height * dpr);
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.scale(canvas.width / width, canvas.height / height);
      const step = width / visible.length;
      const x = (i: number) => step * (i + 0.5);
      const bodyWidth = Math.min(6, step * 0.62);
      visible.forEach((bar, i) => {
        const color = direction(bar.close >= bar.open);
        ctx.strokeStyle = ctx.fillStyle = color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x(i), y(bar.high));
        ctx.lineTo(x(i), y(bar.low));
        ctx.stroke();
        const top = y(Math.max(bar.open, bar.close));
        ctx.fillRect(x(i) - bodyWidth / 2, top, bodyWidth, Math.max(1, Math.abs(y(bar.open) - y(bar.close))));
      });
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = getComputedStyle(canvas).getPropertyValue('--wd-muted').trim();
      ctx.lineWidth = 1;
      ctx.beginPath();
      averages.forEach((value, i) => {
        if (value === null) return;
        if (i === 0 || averages[i - 1] === null) ctx.moveTo(x(i), y(value));
        else ctx.lineTo(x(i), y(value));
      });
      ctx.stroke();
      ctx.lineWidth = 0.75;
      ctx.globalAlpha = 0.65;
      levels.forEach((level, i) => {
        ctx.strokeStyle = direction(i === 0);
        ctx.beginPath();
        ctx.moveTo(0, y(level));
        ctx.lineTo(width, y(level));
        ctx.stroke();
      });
    }
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    window.addEventListener('resize', draw);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', draw);
    };
  }, [bars, suspended, boxUpper, boxLower, colorScheme, theme]);

  if (suspended || bars.length < 2) {
    return <span className="grid h-[68px] place-items-center text-[11px] text-slate-500">{suspended ? '停牌' : '暂无走势'}</span>;
  }
  return <canvas ref={ref} role="img" aria-label="日 K 线与 20 日均线" className="block h-[68px] w-full" />;
}
