import type { AppSettings } from '../types';

/** 格式化价格，缺失统一返回 --（严禁显示 0） */
export function formatPrice(val: number | null | undefined): string {
  if (val === null || val === undefined || Number.isNaN(val)) return '--';
  return val.toFixed(2);
}

/** 格式化涨跌幅，强制带 + / - 符号与两位小数，缺失返回 -- */
export function formatPct(val: number | null | undefined): string {
  if (val === null || val === undefined || Number.isNaN(val)) return '--';
  const sign = val > 0 ? '+' : '';
  return `${sign}${val.toFixed(2)}%`;
}

/** 格式化成交量（简写万股/亿股），配合 title 提示精确股数 */
export function formatVolumeShort(shares: number | null | undefined): string {
  if (shares === null || shares === undefined || Number.isNaN(shares)) return '--';
  if (shares >= 100_000_000) return `${(shares / 100_000_000).toFixed(2)}亿股`;
  if (shares >= 10_000) return `${(shares / 10_000).toFixed(1)}万股`;
  return `${shares.toLocaleString()}股`;
}

/** 格式化成交额（亿元/万元） */
export function formatAmountShort(yuan: number | null | undefined): string {
  if (yuan === null || yuan === undefined || Number.isNaN(yuan)) return '--';
  if (yuan >= 100_000_000) return `${(yuan / 100_000_000).toFixed(2)}亿`;
  if (yuan >= 10_000) return `${(yuan / 10_000).toFixed(1)}万`;
  return `${yuan.toFixed(0)}元`;
}

/** 根据涨跌方向与配色方案返回文字色类 */
export function getDirectionTextClass(
  val: number | null | undefined,
  colorScheme: AppSettings['colorScheme'] = 'cn',
): string {
  if (val === null || val === undefined || val === 0 || Number.isNaN(val)) return 'text-slate-400';
  const isUp = val > 0;
  if (colorScheme === 'cn') {
    return isUp ? 'text-rose-400' : 'text-emerald-400';
  }
  return isUp ? 'text-emerald-400' : 'text-rose-400';
}

/** 根据布尔涨跌/买卖方向返回徽章背景与文字色类 */
export function getDirectionBadgeClass(
  isPositive: boolean,
  colorScheme: AppSettings['colorScheme'] = 'cn',
): string {
  const useRose = colorScheme === 'cn' ? isPositive : !isPositive;
  return useRose
    ? 'bg-rose-500/20 text-rose-300 border-rose-500/30'
    : 'bg-emerald-500/20 text-emerald-300 border-emerald-500/30';
}

/** 根据涨跌方向与配色方案返回十六进制色值（供 Canvas 使用） */
export function getDirectionHex(
  isUp: boolean,
  colorScheme: AppSettings['colorScheme'] = 'cn',
  theme: AppSettings['theme'] = 'dark',
): string {
  const useRed = colorScheme === 'cn' ? isUp : !isUp;
  if (theme === 'light') {
    return useRed ? '#e11d48' : '#059669';
  }
  return useRed ? '#f43f5e' : '#10b981';
}
