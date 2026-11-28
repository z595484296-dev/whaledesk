import { useEffect, useState } from 'react';
import type { ValuationFacts } from '../data/valuationFacts';

const checks: Record<string, string> = {
  match: '与腾讯收盘一致',
  mismatch: '与腾讯收盘不同',
  'no-traded-bar': '腾讯当日无成交日 K',
  'outside-coverage': '日期超出腾讯核验窗口',
  unavailable: '未取得腾讯核验',
};

const checkStyles: Record<string, string> = {
  match: 'bg-emerald-500/10 text-emerald-300',
  mismatch: 'bg-rose-500/10 text-rose-300',
  'no-traded-bar': 'bg-amber-500/10 text-amber-300',
};

const formatMetric = (value: number | null) => value === null ? '—' : value.toFixed(2);

export function ValuationLine({ code }: { code: string }) {
  const [facts, setFacts] = useState<ValuationFacts | null>();
  const [attempt, retry] = useState(0);

  useEffect(() => {
    const abort = new AbortController();
    setFacts(undefined);

    async function load() {
      try {
        const res = await fetch('/whaledesk-api/valuation?code=' + encodeURIComponent(code), { signal: abort.signal });
        if (!res.ok) throw Error();

        // 切股或重试时取消旧请求，并确认返回的证券及来源。
        const data = await res.json();
        if (data.code !== code || data.source !== 'eastmoney') throw Error();
        if (!abort.signal.aborted) setFacts(data);
      } catch {
        if (!abort.signal.aborted) setFacts(null);
      }
    }

    void load();
    return () => abort.abort();
  }, [code, attempt]);

  const record = facts?.record;
  const verification = facts?.verification?.status ?? 'unavailable';
  const metrics = record && [
    { label: 'PE(TTM)', value: formatMetric(record.peTtm) },
    { label: 'PB(MRQ)', value: formatMetric(record.pbMrq) },
    { label: 'PS(TTM)', value: formatMetric(record.psTtm) },
    { label: '收盘', value: record.close === null ? '—' : `${formatMetric(record.close)} 元` },
  ];

  return (
    <div className="border-b border-slate-800/60 px-4 py-2 text-xs text-slate-400" role="status">
      {facts === undefined && '正在核对东方财富估值…'}
      {facts === null && (
        <>
          东方财富估值暂不可用 ·{' '}
          <button
            type="button"
            onClick={() => retry((i) => i + 1)}
            className="rounded border border-slate-700/80 px-2 py-0.5 text-[11px] font-medium text-slate-200 hover:bg-slate-800/40"
          >
            重试
          </button>
        </>
      )}
      {facts && !record && '东方财富暂无估值记录'}
      {record && metrics && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="rounded bg-[#0a101b] px-1.5 py-0.5 text-[11px] font-medium text-slate-300">东方财富</span>
            <time className="tabular-nums" dateTime={record.date}>{record.date}</time>
            <span className="break-words">{record.sector ?? '板块未报'}</span>
          </div>
          <dl className="m-0 flex flex-wrap items-baseline gap-x-3 gap-y-1">
            {metrics.map(({ label, value }) => (
              <div key={label} className="flex items-baseline gap-1.5 whitespace-nowrap">
                <dt className="text-[11px]">{label}</dt>
                <dd className="m-0 text-slate-200 tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          <span className={`ml-auto rounded-full px-2 py-0.5 text-[11px] ${checkStyles[verification] ?? 'bg-[#0a101b] text-slate-400'}`}>
            {checks[verification]}
          </span>
        </div>
      )}
    </div>
  );
}