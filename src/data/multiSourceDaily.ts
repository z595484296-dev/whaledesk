import { readDailySeries } from './quoteFeed';
import {
  dailyRow,
  fromBar,
  mergeRows,
  numeric,
  dayMs,
  shanghaiDay,
  tickerCode,
  type DailyRow,
  type Provider,
} from './dailyRows';

export type History = { code: string; name: string; provider: Provider; bars: DailyRow[] };
export type Snapshot = History & {
  prevClose: number;
  timestamp: number | null;
  pe: number | null;
  pb: number | null;
  turnoverRate: number | null;
  suspended: boolean;
};
const instrument = (c: string) => (c.startsWith('6') ? 'sh' : 'sz') + c;
const ths = (c: string) => c + (c.startsWith('6') ? '.SH' : '.SZ');
const notNull = <T>(v: T | null): v is T => v !== null;
const base = 'https://fuyao.aicubes.cn/api/';
export async function official(path: string, key: string, signal: AbortSignal) {
  const r = await fetch(base + path, {
    headers: { 'X-api-key': key },
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if (!r.ok) throw Error('同花顺服务暂不可用');
  const body = await r.json();
  if (body.code !== 0 || !body.data) throw Error('同花顺数据无效');
  return body.data;
}
async function daily(code: string, source: 'tencent' | 'sina', signal: AbortSignal): Promise<History> {
  if (source === 'tencent') {
    const data = await readDailySeries(code, 'none', 520, signal);
    return { code, name: data.name, provider: source, bars: data.bars.map(fromBar).filter(notNull) };
  }
  const url =
    'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=' +
    instrument(code) +
    '&scale=240&ma=no&datalen=520';
  const r = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]) });
  if (!r.ok) throw Error('新浪行情暂不可用');
  const rows = await r.json();
  if (!Array.isArray(rows)) throw Error('新浪日线响应无效');
  const bars = mergeRows(
    [],
    rows.map((r) => dailyRow(r?.day, r?.open, r?.high, r?.low, r?.close, r?.volume, r?.amount)).filter(notNull),
  );
  if (!bars.length) throw Error('新浪未返回有效日线');
  return { code, name: '', provider: source, bars };
}
async function historicalBatch(codes: string[], key: string, signal: AbortSignal) {
  const end = Date.now(),
    params = new URLSearchParams({
      thscodes: codes.map(ths).join(','),
      interval: '1d',
      adjust: 'none',
      start: String(end - 820 * dayMs),
      end: String(end),
    });
  const data = await official('a-share/prices/historical-batch?' + params, key, signal);
  if (data.adjust !== 'none' || data.interval !== '1d' || !Array.isArray(data.item))
    throw Error('同花顺日线口径无效');
  const result: History[] = [];
  for (const group of data.item) {
    const code = tickerCode(group?.thscode);
    if (!codes.includes(code) || !Array.isArray(group.item)) continue;
    const bars = mergeRows(
      [],
      group.item
        .map((r: Record<string, unknown>) =>
          dailyRow(
            shanghaiDay(r.date_ms),
            r.open_price,
            r.high_price,
            r.low_price,
            r.close_price,
            r.volume,
            r.turnover,
          ),
        )
        .filter(notNull),
    );
    if (bars.length) result.push({ code, name: '', provider: 'hithink', bars });
  }
  return result;
}
async function snapshots(
  codes: string[],
  source: 'tencent' | 'eastmoney' | 'hithink',
  signal: AbortSignal,
  key?: string,
) {
  const result: Snapshot[] = [];
  function add(
    code: string,
    name: unknown,
    row: DailyRow | null,
    prev: unknown,
    pe?: unknown,
    pb?: unknown,
    turnover?: unknown,
    timestamp?: unknown,
  ) {
    const prevClose = numeric(prev);
    if (!codes.includes(code) || !row || prevClose === null || prevClose <= 0) return;
    result.push({
      code,
      name: typeof name === 'string' ? name.trim() : '',
      provider: source,
      bars: [row],
      prevClose,
      pe: numeric(pe),
      pb: numeric(pb),
      turnoverRate: numeric(turnover),
      timestamp: numeric(timestamp),
      suspended: row[5] === 0,
    });
  }
  const bound = AbortSignal.any([signal, AbortSignal.timeout(7000)]);
  if (source === 'tencent') {
    const r = await fetch('https://qt.gtimg.cn/q=' + codes.map(instrument).join(','), { signal: bound });
    if (!r.ok) throw Error('腾讯快照暂不可用');
    const data = new TextDecoder('gbk').decode(await r.arrayBuffer());
    for (const [, id, line] of data.matchAll(/v_((?:sh|sz)\d{6})="([^"]*)"/g)) {
      const q = line.split('~'),
        c = q[2];
      if (!c || id !== instrument(c)) continue;
      const d = (q[30] ?? '').slice(0, 8).replace(/^(\d{4})(\d\d)(\d\d)$/, '$1-$2-$3');
      const v = numeric(q[6]),
        a = numeric(q[37]);
      add(
        c,
        q[1],
        dailyRow(d, q[5], q[33], q[34], q[3], v === null ? null : v * 100, a === null ? null : a * 10000),
        q[4],
        q[39],
        q[46],
        q[38],
        Date.parse(
          d + 'T' + q[30]?.slice(8, 10) + ':' + q[30]?.slice(10, 12) + ':' + q[30]?.slice(12, 14) + '+08:00',
        ),
      );
    }
  } else if (source === 'hithink') {
    const data = await official('a-share/prices/snapshot?thscodes=' + codes.map(ths).join(','), key!, signal);
    for (const r of data.item ?? [])
      add(
        tickerCode(r.thscode),
        r.name,
        dailyRow(
          shanghaiDay(r.timestamp ?? data.timestamp),
          r.open_price,
          r.high_price,
          r.low_price,
          r.last_price,
          r.volume,
          r.turnover,
        ),
        r.prev_price,
        undefined,
        undefined,
        undefined,
        r.timestamp ?? data.timestamp,
      );
  } else {
    const p = new URLSearchParams({
      secids: codes.map((c) => (c.startsWith('6') ? '1.' : '0.') + c).join(','),
      fltt: '2',
      fields: 'f12,f13,f14,f2,f5,f6,f8,f9,f15,f16,f17,f18,f23,f124',
    });
    const r = await fetch('https://push2.eastmoney.com/api/qt/ulist.np/get?' + p, { signal: bound });
    if (!r.ok) throw Error('东方财富快照暂不可用');
    const data = (await r.json()).data?.diff;
    for (const q of Object.values(data ?? {}) as Record<string, unknown>[]) {
      const c = String(q.f12),
        v = numeric(q.f5);
      if (Number(q.f13) !== (c.startsWith('6') ? 1 : 0)) continue;
      add(
        c,
        q.f14,
        dailyRow(shanghaiDay(Number(q.f124) * 1000), q.f17, q.f15, q.f16, q.f2, v === null ? null : v * 100, q.f6),
        q.f18,
        q.f9,
        q.f23,
        q.f8,
        Number(q.f124) * 1000,
      );
    }
  }
  return result;
}
export async function batchSnapshots(codes: string[], signal: AbortSignal, key?: string) {
  const found = new Map<string, Snapshot>();
  for (const source of ['tencent', ...(key ? ['hithink' as const] : []), 'eastmoney'] as const) {
    const missing = codes.filter((c) => !found.has(c)),
      size = source === 'eastmoney' ? 120 : 80;
    let errors = 0;
    for (let i = 0; i < missing.length && errors < 3; i += size) {
      signal.throwIfAborted();
      try {
        const rows = await snapshots(missing.slice(i, i + size), source, signal, key);
        errors = rows.length ? 0 : errors + 1;
        for (const s of rows) found.set(s.code, s);
      } catch {
        signal.throwIfAborted();
        errors++;
      }
    }
  }
  return found;
}
export async function coldHistories(
  codes: string[],
  key: string | undefined,
  signal: AbortSignal,
  accept: (h: History) => void,
  delay = 60,
) {
  let pending = codes;
  for (const source of ['tencent', 'sina'] as const) {
    let cursor = 0,
      errors = 0,
      tripped = false,
      nextStart = 0;
    const retry: string[] = [];
    async function worker() {
      while (!tripped && cursor < pending.length) {
        signal.throwIfAborted();
        const code = pending[cursor++];
        const wait = Math.max(0, nextStart - Date.now());
        nextStart = Date.now() + wait + delay;
        if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
        signal.throwIfAborted();
        if (tripped) {
          retry.push(code);
          break;
        }
        try {
          const h = await daily(code, source, signal);
          if (!h.bars.length) throw Error('日线为空');
          accept(h);
          errors = 0;
        } catch {
          signal.throwIfAborted();
          retry.push(code);
          if (++errors >= 3) tripped = true;
        }
      }
    }
    await Promise.allSettled(Array.from({ length: 3 }, worker));
    signal.throwIfAborted();
    pending = [...retry, ...pending.slice(cursor)];
  }
  let errors = 0;
  if (key)
    for (let i = 0; i < pending.length && errors < 3; i += 10) {
      signal.throwIfAborted();
      try {
        const batch = await historicalBatch(pending.slice(i, i + 10), key, signal);
        errors = batch.length ? 0 : errors + 1;
        for (const h of batch) accept(h);
      } catch {
        signal.throwIfAborted();
        errors++;
      }
    }
}
