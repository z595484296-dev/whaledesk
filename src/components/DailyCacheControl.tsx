import { useEffect, useRef, useState } from 'react';

interface Status {
  mode: 'parquet' | 'http-fallback';
  cachedCount: number;
  freshCount: number;
  marketTradeDate: string | null;
  lastWarmAt: string | null;
  lastError: string | null;
  running: boolean;
  progress: { done: number; total: number; label: string };
}
export function DailyCacheControl({
  compact = false,
  onComplete,
}: {
  compact?: boolean;
  onComplete?: () => void;
}) {
  const [status, setStatus] = useState<Status | null>(null),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [sequence, reload] = useState(0);
  const controller = useRef<AbortController | null>(null),
    pending = useRef(false),
    wasRunning = useRef(false);
  const callback = useRef(onComplete);
  callback.current = onComplete;
  useEffect(() => {
    const life = new AbortController();
    controller.current = life;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      let delay = 15000;
      try {
        const res = await fetch('/whaledesk-api/cache/status', { signal: life.signal });
        if (!res.ok) throw Error();
        const value: Status = await res.json();
        if (typeof value.cachedCount !== 'number' || !value.progress) throw Error();
        if (life.signal.aborted) return;
        setStatus(value);
        setError('');
        if (wasRunning.current && !value.running) callback.current?.();
        wasRunning.current = value.running;
        delay = value.running ? 1500 : 15000;
      } catch {
        if (!life.signal.aborted) setError('暂时无法读取缓存状态');
      }
      if (!life.signal.aborted) timer = setTimeout(poll, delay);
    }
    void poll();
    return () => {
      life.abort();
      clearTimeout(timer);
    };
  }, [sequence]);
  async function warm(forceFull: boolean) {
    if (pending.current || status?.running) return;
    const signal = controller.current?.signal;
    pending.current = true;
    setBusy(true);
    try {
      const res = await fetch('/whaledesk-api/cache/warm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forceFull }),
        signal,
      });
      if (!res.ok) throw Error();
      const value = await res.json();
      if (!signal?.aborted) {
        setStatus(value);
        wasRunning.current = true;
        reload((n) => n + 1);
      }
    } catch {
      if (!signal?.aborted) setError('同步未启动，请重试');
    } finally {
      pending.current = false;
      if (!signal?.aborted) setBusy(false);
    }
  }
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 bg-(--wd-panel) px-4 py-2 text-xs">
      {!compact && <strong>本地全 A 日 K 缓存</strong>}
      <span role="status">
        {status?.running
          ? status.progress.label
          : error || (status ? '已缓存 ' + status.cachedCount + ' 只' : '正在读取缓存…')}
      </span>
      {status?.running && status.progress.total > 0 && (
        <progress
          aria-label="同步进度"
          value={status.progress.done}
          max={status.progress.total}
          className="w-20"
        />
      )}
      {!compact && status && (
        <span className="text-(--wd-muted)">
          {status.mode === 'parquet' ? '同花顺官方 Parquet 全 A' : '多源 HTTP 容灾'} · 最新交易日{' '}
          {status.marketTradeDate ?? '--'} · 上次同步{' '}
          {status.lastWarmAt
            ? new Date(status.lastWarmAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
            : '--'}
        </span>
      )}
      {status?.lastError && !status.running && <span className="text-(--wd-muted)">{status.lastError}</span>}
      <button
        type="button"
        className="wd-action"
        disabled={busy || status?.running}
        onClick={() => void warm(false)}
      >
        {compact ? '增量更新' : '增量同步'}
      </button>
      {!compact && (
        <button
          type="button"
          className="wd-action"
          disabled={busy || status?.running}
          onClick={() => void warm(true)}
        >
          重建全 A 库
        </button>
      )}
    </div>
  );
}
