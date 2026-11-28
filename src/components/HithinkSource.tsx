import { useEffect, useRef, useState } from 'react';
import type { HithinkStatus } from '../data/hithinkStatus';

const states = {
  missing: { label: '密钥未加载', dot: 'bg-amber-400' },
  configured: { label: '已配置 · 未检测', dot: 'bg-sky-400' },
  connected: { label: '行情已连通', dot: 'bg-emerald-400' },
  failed: { label: '检测失败', dot: 'bg-rose-400' },
  unknown: { label: '状态不可用', dot: 'bg-neutral-500' },
  loading: { label: '读取中', dot: 'bg-neutral-500' },
  standalone: { label: '在 DeepSeek 客户端自动启用', dot: 'bg-neutral-500' },
  probing: { label: '正在检测', dot: 'bg-neutral-500' },
};

export function HithinkSource({ embedded }: { embedded: boolean }) {
  const [result, setResult] = useState<HithinkStatus | { state: 'unknown' | 'loading' }>({ state: 'loading' });
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);

  const load = async (probe: boolean) => {
    // 新请求接管状态，避免初次读取覆盖主动探测结果。
    active.current?.abort();
    const ctrl = new AbortController();
    active.current = ctrl;
    setBusy(probe);

    try {
      const response = await fetch('/whaledesk-api/sources/hithink', {
        method: probe ? 'POST' : 'GET',
        signal: ctrl.signal,
        cache: 'no-store',
      });
      if (!response.ok) throw Error();

      const data = await response.json();
      if (!['missing', 'configured', 'connected', 'failed'].includes(data?.state)) throw Error();
      if (!ctrl.signal.aborted) setResult(data);
    } catch {
      if (!ctrl.signal.aborted) setResult({ state: 'unknown' });
    } finally {
      if (!ctrl.signal.aborted) setBusy(false);
    }
  };

  useEffect(() => {
    if (embedded) void load(false);
    return () => active.current?.abort();
  }, [embedded]);

  const status = states[!embedded ? 'standalone' : busy ? 'probing' : result.state];
  let detail: string | undefined;

  switch (result.state) {
    case 'missing':
      detail = '请配置同花顺密钥，再重新打开 DeepSeek 客户端。';
      break;
    case 'unknown':
      detail = '暂时无法读取连接状态。';
      break;
    case 'failed':
      detail = result.message;
      break;
    case 'connected':
      if (result.checkedAt) {
        detail = '上次检测 ' + new Date(result.checkedAt).toLocaleTimeString('zh-CN');
      }
      break;
  }

  return (
    <div className="flex min-w-0 flex-col gap-1.5 bg-[#0e1624] px-4 py-3 text-xs">
      <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
        <span className="font-medium text-slate-100">同花顺官方数据</span>
        <span
          role="status"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[#0a101b] px-2 py-0.5 text-[11px] text-slate-400"
        >
          <span className="inline-flex size-3 shrink-0 items-center justify-center" aria-hidden="true">
            {busy ? <span className="wd-spinner" /> : <span className={`size-[6px] rounded-full ${status.dot}`} />}
          </span>
          <span key={status.label} className="wd-enter-fade">{status.label}</span>
        </span>
      </div>
      <div className="text-[11px] leading-relaxed text-slate-500">
        可查个股行情、未复权日 K、交易日历和涨停、炸板统计。
      </div>
      {embedded && (
        <div className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-1 pt-1 text-[11px]">
          <button
            type="button"
            disabled={busy}
            aria-busy={busy}
            onClick={() => void load(true)}
            className="wd-pressable shrink-0 rounded border border-slate-700/80 px-2 py-0.5 text-[11px] font-medium text-slate-200 enabled:hover:bg-slate-800/40 disabled:cursor-not-allowed disabled:opacity-60"
          >
            检测连接
          </button>
          <span key={detail} className={`${busy ? 'invisible' : 'wd-enter-fade'} min-w-0 break-words text-slate-400`}>{detail}</span>
        </div>
      )}
    </div>
  );
}
