import { asyncBufferFromFile, parquetMetadataAsync, parquetReadObjects } from 'hyparquet';
import { compressors } from 'hyparquet-compressors';
import { createReadStream, createWriteStream } from 'node:fs';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import {
  dailyRow,
  dayMs,
  mergeRows,
  numeric,
  shanghaiDay,
  tickerCode,
  type DividendMap,
  type DailyRow,
} from '../data/dailyRows';
import { official } from '../data/multiSourceDaily';

export const shardId = (code: string) => String(Number(code) % 32).padStart(2, '0');
export type Tickers = Record<string, { name: string; isST: boolean }>;
export type Progress = (
  phase: 'downloading' | 'parsing' | 'writing' | 'syncing-http',
  done: number,
  total: number,
  label: string,
) => void;
type Kind = 'daily-k' | 'daily-k-10d' | 'adjustment-factors';
const priceCols = [
  'thscode',
  'date_ms',
  'open_price',
  'high_price',
  'low_price',
  'close_price',
  'volume',
  'turnover',
];
const dividendCols = ['thscode', 'ticker', 'ex_date_ms', 'dividend_per_share'];

async function download(kind: Kind, key: string, dir: string, signal: AbortSignal) {
  const data = await official('dump/market-dumps/' + kind + '/download-url', key, signal);
  const url = new URL(data.presigned_url);
  if (url.protocol !== 'https:') throw Error('同花顺未返回有效下载地址');
  const bound = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
  const response = await fetch(url, { signal: bound });
  if (!response.ok || !response.body) throw Error('同花顺行情包下载失败');
  const path = join(dir, kind + '.parquet.part');
  await pipeline(
    Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
    createWriteStream(path, { flags: 'wx' }),
    { signal: bound },
  );
  return path;
}
export async function parseDump(
  path: string,
  columns: string[],
  signal: AbortSignal,
  consume: (rows: Record<string, unknown>[]) => Promise<void>,
  progress?: (done: number, total: number) => void,
  batch = 150000,
) {
  if (!Number.isSafeInteger(batch) || batch < 1 || batch > 150000) throw Error('行情包分批行数无效');
  const file = await asyncBufferFromFile(path),
    metadata = await parquetMetadataAsync(file),
    count = Number(metadata.num_rows);
  if (
    !Number.isSafeInteger(count) ||
    count <= 0 ||
    !columns.every((c) => metadata.schema.some((s) => s.name === c))
  )
    throw Error('行情包字段或行数无效');
  for (let rowStart = 0; rowStart < count; rowStart += batch) {
    signal.throwIfAborted();
    const rowEnd = Math.min(rowStart + batch, count);
    const rows = await parquetReadObjects({ file, metadata, columns, compressors, rowStart, rowEnd });
    signal.throwIfAborted();
    await consume(rows);
    progress?.(rowEnd, count);
  }
}
export async function prepareParquet(
  kind: 'daily-k' | 'daily-k-10d',
  key: string,
  dir: string,
  ref: string,
  signal: AbortSignal,
  progress: Progress,
) {
  const tickers: Tickers = {};
  const pages = new Set<string>();
  for (let offset = 0; ; ) {
    const data = await official('meta/tickers/list?asset_type=a-share&limit=10000&offset=' + offset, key, signal);
    if (!Array.isArray(data.item)) throw Error('同花顺代码表无效');
    const fingerprint = data.item.map((r: { thscode: string }) => r?.thscode).join(',');
    if (pages.has(fingerprint)) throw Error('同花顺代码表重复分页');
    pages.add(fingerprint);
    for (const r of data.item) {
      const code = tickerCode(r.thscode),
        name = typeof r.name === 'string' ? r.name.trim() : '';
      if (code && name && !r.end_date) tickers[code] = { name, isST: /ST/i.test(name) };
    }
    offset += data.item.length;
    if (!data.item.length || (Number.isInteger(data.total) ? offset >= data.total : data.item.length < 10000))
      break;
  }
  if (!Object.keys(tickers).length) throw Error('同花顺代码表为空');
  let latest = '',
    accepted = 0;
  const cutoff = Date.parse(ref + 'T00:00:00+08:00') - 820 * dayMs;
  progress('downloading', 0, 1, kind === 'daily-k' ? '正在下载十年日线' : '正在下载近十日增量');
  const path = await download(kind, key, dir, signal);
  await parseDump(
    path,
    priceCols,
    signal,
    async (rows) => {
      const groups = new Map<string, DailyRow[]>();
      for (const r of rows) {
        const code = tickerCode(r.thscode),
          ms = Number(r.date_ms);
        if (!tickers[code] || ms < cutoff) continue;
        const d = shanghaiDay(ms);
        if (d > ref) continue;
        const bar = dailyRow(d, r.open_price, r.high_price, r.low_price, r.close_price, r.volume, r.turnover);
        if (!bar) continue;
        const list = groups.get(code) ?? [];
        if (list.length === 520 && d > list[519][0]) {
          list.shift();
          list.push(bar);
        } else if (list.length === 520) {
          groups.set(code, mergeRows(list, [bar]));
          continue;
        } else {
          list.push(bar);
          if (list.length === 520) list.splice(0, 520, ...mergeRows([], list));
        }
        groups.set(code, list);
        if (d > latest) latest = d;
        accepted++;
      }
      const buckets = new Map<string, string[]>();
      for (const [code, bars] of groups) {
        const id = shardId(code),
          lines = buckets.get(id) ?? [];
        lines.push(JSON.stringify([code, bars]));
        buckets.set(id, lines);
      }
      for (const [id, lines] of buckets)
        await writeFile(join(dir, id + '.rows'), lines.join('\n') + '\n', { signal, flag: 'a' });
    },
    (n, total) => progress('parsing', n, total, '正在解析未复权日线'),
  );
  await rm(path);
  if (!accepted) throw Error('官方包没有可用的近期沪深日线');
  progress('downloading', 0, 1, '正在下载分红记录');
  const adj = await download('adjustment-factors', key, dir, signal);
  const events: DividendMap = Object.fromEntries(Object.keys(tickers).map((c) => [c, []]));
  await parseDump(adj, dividendCols, signal, async (rows) => {
    for (const r of rows) {
      const code = tickerCode(r.thscode),
        d = shanghaiDay(r.ex_date_ms),
        cash = numeric(r.dividend_per_share);
      if (!tickers[code]) continue;
      if (r.ticker !== code || !d) {
        delete events[code];
        continue;
      }
      if (d > ref || Number(r.ex_date_ms) < cutoff) continue;
      if (cash === null || cash < 0) {
        delete events[code];
        continue;
      }
      if (cash > 0) events[code]?.push({ exDate: d, dividendPerShare: cash });
    }
  });
  await rm(adj);
  return { tickers, events, latest };
}
export async function readStagedShard(dir: string, id: string, signal: AbortSignal) {
  const grouped = new Map<string, DailyRow[]>();
  const stream = createReadStream(join(dir, id + '.rows'), { encoding: 'utf8', signal });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      signal.throwIfAborted();
      const [code, rows] = JSON.parse(line) as [string, DailyRow[]];
      grouped.set(code, mergeRows(grouped.get(code) ?? [], rows));
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally {
    lines.close();
    stream.destroy();
  }
  return grouped;
}
