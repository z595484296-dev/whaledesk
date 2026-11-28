import { useEffect, useState } from 'react';
import type { CompanyNotice } from '../data/companyHistory';
import { useWorkbench } from '../store/useWorkbenchStore';

export function CompanyNotices({ code, focusId }: { code: string; focusId?: string }) {
  const [kind, setKind] = useState<'recent' | 'annual'>('recent');
  const [attempt, retry] = useState(0);
  const [rows, setRows] = useState<{ key: string; items?: CompanyNotice[]; error?: boolean }>();
  const [status, setStatus] = useState('');
  const { sendToHostChat } = useWorkbench();
  const key = code + ':' + kind + ':' + attempt;

  useEffect(() => {
    const abort = new AbortController();
    setStatus('');

    async function load() {
      try {
        const query = new URLSearchParams({ code, kind });
        const res = await fetch('/whaledesk-api/company-announcements?' + query, { signal: abort.signal });
        if (!res.ok) throw Error();

        // 切换股票或公告类别后，只接受与本次请求对应的结果。
        const data = await res.json();
        if (data.code !== code || data.kind !== kind || !Array.isArray(data.items)) throw Error();
        if (!abort.signal.aborted) setRows({ key, items: data.items });
      } catch {
        if (!abort.signal.aborted) setRows({ key, error: true });
      }
    }

    void load();
    return () => abort.abort();
  }, [code, kind, key]);

  const current = rows?.key === key ? rows : undefined;

  const sendNotice = async (notice: CompanyNotice) => {
    const msg = '请解读这份巨潮公告，先读取原文，再区分披露事实和你的判断。若不能读取，请说明，不要仅凭标题推测。公告资料：'
      + JSON.stringify({ code: notice.code, title: notice.title, date: notice.published, url: notice.url });
    try {
      setStatus(await sendToHostChat?.(msg)
        ? '已发送至 DeepSeek 会话。'
        : '未发送，请在 Harness 会话中打开此公告链接。');
    } catch {
      setStatus('发送失败，请重试。');
    }
  };

  return (
    <section aria-label="巨潮资讯公告" className="px-4 py-2 text-xs">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-800 pb-2">
        <span className="font-semibold text-slate-100">巨潮资讯</span>
        <div className="flex gap-0.5 rounded-md border border-slate-800 bg-(--wd-recess) p-0.5">
          {(['recent', 'annual'] as const).map((tab) => (
            <button
              type="button"
              key={tab}
              aria-pressed={kind === tab}
              className={`rounded px-2 py-0.5 text-[11px] ${
                kind === tab ? 'bg-(--wd-panel) font-semibold text-(--wd-ink)' : 'text-slate-400 hover:text-(--wd-ink)!'
              }`}
              onClick={() => setKind(tab)}
            >
              {tab === 'recent' ? '最新公告' : '年度报告'}
            </button>
          ))}
        </div>
      </div>

      {!current && <p role="status" className="m-0 py-3 text-slate-400">正在读取公告…</p>}
      {current?.error && (
        <p role="status" className="m-0 py-3 text-slate-400">
          未能读取巨潮公告。{' '}
          <button type="button" onClick={() => retry((n) => n + 1)} className="text-cyan-400 hover:underline">
            重试
          </button>
        </p>
      )}
      {current && !current.error && (
        current.items?.length ? (
          <ul className="m-0 list-none divide-y divide-slate-800/50 p-0">
            {current.items.map((notice) => (
              <li
                key={notice.id}
                className={`relative flex flex-wrap items-baseline gap-x-3 gap-y-1.5 py-2.5 pl-2.5 ${
                  notice.id === focusId ? 'bg-amber-500/5 before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-amber-500/70' : ''
                }`}
              >
                <time className="w-20 shrink-0 tabular-nums text-slate-400">{notice.published}</time>
                <a
                  href={notice.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="min-w-0 grow basis-32 break-words text-cyan-300 hover:underline"
                >
                  {notice.title} ↗
                </a>
                <button
                  type="button"
                  className="ml-auto shrink-0 rounded border border-slate-700/80 px-2 py-0.5 text-[11px] font-medium text-slate-300 hover:bg-slate-800/40"
                  onClick={() => void sendNotice(notice)}
                >
                  请 DeepSeek 解读
                </button>
              </li>
            ))}
          </ul>
        ) : <p className="m-0 py-3 text-slate-400">查询范围内未找到公告。</p>
      )}
      {status && <p role="status" className="m-0 py-1 text-slate-400">{status}</p>}
    </section>
  );
}
