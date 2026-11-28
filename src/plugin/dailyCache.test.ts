import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { batchSnapshots, coldHistories } from '../data/multiSourceDaily';
import { readDividendYields } from '../data/fundamentals';
import {
  getCachedDividendsMap,
  getCachedTickersMap,
  getDailyCacheStatus,
  needsDailySync,
  readCachedStock,
  readAllCachedStocks,
  warmDailyCache,
  writeFetchedStocks,
} from './dailyCache';
import { parseDump, shardId } from './parquetSync';
import { BLUECHIP_POOL_CODES } from '../data/financialPool';
import { screenPool, stockDetails } from './screenPool';
import { INITIAL_STRATEGIES } from '../data/initialState';
import { cachedStock, dailyRow, mergeRows, shanghaiDay, tickerCode } from '../data/dailyRows';

let dir: string;
const fixture = (name: string) => fileURLToPath(new URL('./fixtures/' + name + '.parquet', import.meta.url));
const sessions = ['2026-11-25', '2026-11-26', '2026-11-27'];
const dayWire = (id: string, days: string[], price = 10) =>
  Response.json({
    data: {
      [id]: {
        qt: { [id]: ['', '名称', id.slice(2)] },
        day: days.map((d) => [d, price, price, price + 1, price - 1, 100]),
      },
    },
  });
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wd-cache-'));
  vi.stubEnv('WHALEDESK_DAILY_CACHE_DIR', dir);
  vi.stubEnv('HITHINK_FINANCE_API_KEY', '');
  vi.setSystemTime(new Date('2026-11-28T02:00:00Z'));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { force: true, recursive: true });
});

it('解析真实 ZSTD 行组样本，按批裁列且保留 BigInt，排除错配交易所和无效日期', async () => {
  const sizes: number[] = [];
  await parseDump(
    fixture('daily-k-10d'),
    ['thscode', 'date_ms'],
    new AbortController().signal,
    async (rows) => {
      sizes.push(rows.length);
      for (const r of rows) {
        expect(Object.keys(r)).toEqual(['thscode', 'date_ms']);
        expect(typeof r.date_ms).toBe('bigint');
      }
      expect(shanghaiDay(rows[0].date_ms)).toMatch(/^2026-11-/);
    },
    undefined,
    3,
  );
  expect(sizes).toEqual([3, 3, 3, 3, 3, 3, 2]);
  expect(tickerCode('000001.SH')).toBe('');
  expect(tickerCode('830001.BJ')).toBe('');
  expect(dailyRow('2026-02-30', 1, 2, 1, 2, 100)).toBeNull();
});
it('官方冷启动原子写32片，释放临时文件，再次只取10日包；实际分红按元/股计算', async () => {
  vi.stubEnv('HITHINK_FINANCE_API_KEY', 'test');
  const kinds: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input));
      if (u.search.includes('sh000300')) return dayWire('sh000300', sessions);
      if (u.pathname.endsWith('/tickers/list'))
        return Response.json({
          code: 0,
          data: {
            total: 2,
            item: [
              { thscode: '600519.SH', name: '贵州茅台' },
              { thscode: '000001.SZ', name: '平安银行' },
            ],
          },
        });
      if (u.pathname.endsWith('download-url')) {
        const kind = u.pathname.split('/').at(-2)!;
        kinds.push(kind);
        return Response.json({ code: 0, data: { presigned_url: 'https://fixture.local/' + kind } });
      }
      if (u.hostname === 'fixture.local') {
        expect(init?.headers).toBeUndefined();
        const buf = await readFile(fixture(u.pathname.includes('adjustment') ? 'adj-factors' : 'daily-k-10d'));
        const response = new Response(new Uint8Array(buf));
        response.arrayBuffer = () => {
          throw Error('不能整包读入内存');
        };
        return response;
      }
      throw Error('意外的测试请求');
    }),
  );
  await warmDailyCache();
  expect(await getDailyCacheStatus()).toMatchObject({
    mode: 'parquet',
    cachedCount: 2,
    freshCount: 2,
    marketTradeDate: '2026-11-27',
    phase: 'idle',
  });
  expect((await readdir(join(dir, 'shards'))).sort()).toEqual(
    Array.from({ length: 32 }, (_, i) => String(i).padStart(2, '0') + '.json'),
  );
  expect(await readdir(join(dir, 'tmp'))).toEqual([]);
  const stock = await readCachedStock('600519');
  expect(stock?.bars).toHaveLength(10);
  expect(stock?.bars.at(-1)?.close).toBe(1472.36);
  expect((await getCachedTickersMap())['600519'].name).toBe('贵州茅台');
  const dividends = await getCachedDividendsMap(),
    total = dividends['600519'].filter((r) => r.exDate > '2025-11-27').reduce((n, r) => n + r.dividendPerShare, 0);
  expect(total).toBeGreaterThan(28);
  expect(
    (await readDividendYields(['600519'], { '600519': 1472.36 }, dividends, { refDate: '2026-11-27' }))['600519'],
  ).toBe(Number(((100 * total) / 1472.36).toFixed(2)));
  await warmDailyCache();
  expect(kinds).toEqual(['daily-k', 'adjustment-factors', 'daily-k-10d', 'adjustment-factors']);
  expect((await readCachedStock('600519'))?.bars).toHaveLength(10);
  expect(await readAllCachedStocks()).toHaveLength(2);
  // 相同分片的并行回写不能覆盖另一只股票。
  await Promise.all(['600007', '600039'].map((code) => writeFetchedStocks([{ ...stock!, code }])));
  const file = JSON.parse(await readFile(join(dir, 'shards', shardId('600007') + '.json'), 'utf8'));
  expect(Object.keys(file)).toEqual(expect.arrayContaining(['600007', '600039']));
});
it('无密钥冷拉包含所有请求代码，腾讯连续失败后熔断改用新浪', async () => {
  const codes = Array.from({ length: 12 }, (_, i) => String(600001 + i));
  let attempts = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const u = new URL(String(input));
      if (u.search.includes('sh000300')) return dayWire('sh000300', sessions);
      if (u.hostname === 'money.finance.sina.com.cn')
        return Response.json([{ day: sessions[2], open: 9, close: 10, high: 11, low: 8, volume: 12345 }]);
      attempts++;
      return new Response('WAF', { status: 501 });
    }),
  );
  await warmDailyCache({ codes });
  expect(await getDailyCacheStatus()).toMatchObject({ mode: 'http-fallback', cachedCount: 12, freshCount: 12 });
  expect(attempts).toBeLessThan(codes.length * 2);
  expect((await readCachedStock(codes[11]))?.bars.at(-1)?.volume).toBe(12345);
});
it('批量快照只追加连续交易日，除权昨收错配和停牌逐股回拉，保留真实成交量', async () => {
  const codes = ['600011', '600900', '600519'];
  let current = false;
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const u = new URL(String(input)),
        days = current ? sessions : sessions.slice(0, 2);
      if (u.search.includes('sh000300')) return dayWire('sh000300', days);
      if (u.hostname === 'qt.gtimg.cn') {
        const lines = codes.map((c, i) => {
          const q = Array<string>(48).fill('');
          q[1] = 'A';
          q[2] = c;
          q[3] = '10';
          q[4] = i === 1 ? '8' : '10.015';
          q[5] = '9.5';
          q[6] = i === 2 ? '0' : '123';
          q[30] = '20261127150000';
          q[33] = '11';
          q[34] = '9';
          q[37] = '3';
          return 'v_sh' + c + '="' + q.join('~') + '";';
        });
        return new Response(lines.join('\n'));
      }
      const id = u.searchParams.get('param')!.split(',')[0];
      calls.push(id);
      return dayWire(id, days);
    }),
  );
  await warmDailyCache({ codes });
  current = true;
  calls.length = 0;
  await warmDailyCache({ codes });
  expect(calls.sort()).toEqual(['sh600519', 'sh600900']);
  const row = (await readCachedStock('600011'))?.bars.at(-1);
  expect(row).toMatchObject({ date: sessions[2], volume: 12300, amount: 30000 });
});
it('无腾讯响应时逐批降级东财，验证证券身份与批量报价单位', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('gtimg')
        ? new Response('限流', { status: 503 })
        : Response.json({
            data: {
              diff: [
                {
                  f12: '600011',
                  f13: 1,
                  f14: '华能国际',
                  f17: 9,
                  f15: 11,
                  f16: 9,
                  f2: 10,
                  f18: 9.9,
                  f5: 12,
                  f6: 5000,
                  f124: 1795762800,
                },
              ],
            },
          }),
    ),
  );
  const snap = (await batchSnapshots(['600011'], new AbortController().signal)).get('600011');
  expect(snap).toMatchObject({ provider: 'eastmoney', prevClose: 9.9 });
  expect(snap?.bars[0].slice(-2)).toEqual([1200, 5000]);
});
it('预热防重入，取消在途请求后清理锁且可重新开始', async () => {
  const controller = new AbortController();
  let notify!: () => void;
  const ready = new Promise<void>((r) => (notify = r));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_u: unknown, opts: RequestInit) => {
      notify();
      return new Promise<Response>((_, reject) =>
        opts.signal!.addEventListener('abort', () => reject(Error('已取消')), { once: true }),
      );
    }),
  );
  const first = warmDailyCache({ codes: ['600011'], signal: controller.signal });
  expect(warmDailyCache({ codes: ['600900'] })).toBe(first);
  await ready;
  controller.abort();
  await expect(first).rejects.toThrow();
  expect(await getDailyCacheStatus()).toMatchObject({ running: false, phase: 'idle', lastError: '同步已取消' });
});
it('乱序行与重复日期合并仅保留最近520天', () => {
  const rows = Array.from(
    { length: 630 },
    (_, i) => dailyRow(shanghaiDay(Date.UTC(2024, 1, 1) + i * 86400000), 9, 11, 8, 10, 100)!,
  );
  const merged = mergeRows([...rows].reverse(), [rows.at(-1)!]);
  expect(merged).toHaveLength(520);
  expect(merged[0]).toEqual(rows[110]);
  expect(merged.at(-1)).toEqual(rows.at(-1));
});

it('官方包滞后时用昨收复核同日盘中快照，收盘补价并继续等待正式日线', async () => {
  vi.stubEnv('HITHINK_FINANCE_API_KEY', 'test');
  let hour = '10',
    price = '1480';
  vi.setSystemTime(new Date('2026-11-30T02:05:00Z'));
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    if (u.search.includes('sh000300')) return dayWire('sh000300', [...sessions, '2026-11-30']);
    if (u.pathname.endsWith('/tickers/list'))
      return Response.json({ code: 0, data: { total: 1, item: [{ thscode: '600519.SH', name: '贵州茅台' }] } });
    if (u.pathname.endsWith('download-url'))
      return Response.json({
        code: 0,
        data: { presigned_url: 'https://fixture.local/' + u.pathname.split('/').at(-2) },
      });
    if (u.hostname === 'fixture.local')
      return new Response(
        new Uint8Array(await readFile(fixture(u.pathname.includes('adjustment') ? 'adj-factors' : 'daily-k-10d'))),
      );
    if (u.hostname === 'qt.gtimg.cn') {
      const q = Array<string>(48).fill('');
      q[1] = '贵州茅台';
      q[2] = '600519';
      q[3] = price;
      q[4] = '1472.36';
      q[5] = '1470';
      q[6] = '20';
      q[30] = '20261130' + hour + '0000';
      q[33] = '1500';
      q[34] = '1450';
      q[37] = '7';
      return new Response('v_sh600519="' + q.join('~') + '";');
    }
    throw Error('意外请求');
  });
  await warmDailyCache();
  expect((await readCachedStock('600519'))?.bars.at(-1)?.close).toBe(1480);
  vi.setSystemTime(new Date('2026-11-30T07:20:00Z'));
  hour = '15';
  price = '1460';
  await warmDailyCache();
  const bars = (await readCachedStock('600519'))!.bars;
  expect(bars).toHaveLength(11);
  expect(bars.at(-1)?.close).toBe(1460);
  expect((await getDailyCacheStatus()).closedDate).not.toBe('2026-11-30');
});

it('腾讯和新浪同时熔断后，同花顺按10只补齐全部未复权日线', async () => {
  const codes = Array.from({ length: 21 }, (_, i) => String(600100 + i)),
    batches: number[] = [],
    received: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    if (!u.pathname.endsWith('historical-batch')) throw Error('行情限流');
    expect(new Headers(init?.headers).get('X-api-key')).toBe('test');
    expect(u.searchParams.get('adjust')).toBe('none');
    const tickers = u.searchParams.get('thscodes')!.split(',');
    batches.push(tickers.length);
    return Response.json({
      code: 0,
      data: {
        interval: '1d',
        adjust: 'none',
        item: tickers.map((thscode) => ({
          thscode,
          item: [
            {
              date_ms: 1795708800000,
              open_price: 10,
              close_price: 10,
              high_price: 11,
              low_price: 9,
              volume: 1234,
              turnover: 12340,
            },
          ],
        })),
      },
    });
  });
  await coldHistories(
    codes,
    'test',
    new AbortController().signal,
    (h) => {
      expect(h.provider).toBe('hithink');
      received.push(h.code);
    },
    0,
  );
  expect(batches).toEqual([10, 10, 1]);
  expect(received.sort()).toEqual(codes);
});
it('下载中取消会关闭流、清空临时目录并保留上次成功的缓存', async () => {
  vi.stubEnv('HITHINK_FINANCE_API_KEY', 'test');
  let started!: () => void;
  const ready = new Promise<void>((r) => (started = r)),
    ctrl = new AbortController();
  const cancel = vi.fn();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    if (u.search.includes('sh000300')) return dayWire('sh000300', sessions);
    if (u.pathname.endsWith('/tickers/list'))
      return Response.json({ code: 0, data: { item: [{ thscode: '600519.SH', name: '贵州茅台' }] } });
    if (u.pathname.endsWith('/download-url'))
      return Response.json({ code: 0, data: { presigned_url: 'https://fixture.local/stream' } });
    return new Response(
      new ReadableStream({
        pull(c) {
          c.enqueue(new Uint8Array([1, 2, 3]));
          started();
          return new Promise(() => {});
        },
        cancel,
      }),
    );
  });
  const t = warmDailyCache({ signal: ctrl.signal });
  await ready;
  ctrl.abort();
  await expect(t).rejects.toThrow();
  expect(await readdir(join(dir, 'tmp'))).toEqual([]);
  expect(cancel).toHaveBeenCalledOnce();
  expect((await getDailyCacheStatus()).running).toBe(false);
});

it('全 A 形态按完整历史评估，整期财报分页只查一次，回包保留完整漏斗与65根缩略日线', async () => {
  const codes = Array.from({ length: 200 }, (_, i) => String(600100 + i));
  const bars = Array.from(
    { length: 80 },
    (_, i) => dailyRow(shanghaiDay(Date.parse('2026-11-27') - (79 - i) * 86400000), 10, 11, 9, 10, 200)!,
  );
  await writeFetchedStocks(
    codes.map((code) =>
      cachedStock({
        code,
        name: '标的' + code,
        board: '主板',
        isST: false,
        latestDate: '2026-11-27',
        updatedAt: new Date().toISOString(),
        provider: 'tencent',
        bars,
      }),
    ),
  );
  let pages = 0,
    profiles = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const p = new URL(String(input)).searchParams,
      report = p.get('reportName');
    const data =
      report === 'RPT_LICO_FN_CPD'
        ? p.get('columns') === 'REPORTDATE'
          ? [{ REPORTDATE: '2026-09-30' }]
          : (pages++,
            codes.map((c, i) => ({ SECURITY_CODE: c, REPORTDATE: '2026-09-30', WEIGHTAVG_ROE: i < 3 ? 20 : 1 })))
        : [];
    if (report === 'RPT_WEB_RESPREDICT') profiles += (p.get('filter')?.match(/"\d{6}"/g) ?? []).length;
    return Response.json({ success: true, code: 0, result: { data, pages: 1 } });
  });
  const s = INITIAL_STRATEGIES[0];
  const summary = await screenPool(
    {
      ...s,
      rules: {
        ...s.rules,
        poolPreset: 'all_a',
        excludeLoss: false,
        minRoePct: 8,
        minDividendYieldPct: undefined,
        disabledBlocks: ['low', 'box', 'price', 'vol'],
      },
    },
    [],
    new AbortController().signal,
  );
  expect(pages).toBe(1);
  expect(profiles).toBe(180);
  expect(summary.counts).toMatchObject({ breakout: 3, rejected: 197 });
  expect(summary.items).toHaveLength(123);
  expect(summary.items.every((i) => i.stock.bars.length === 65)).toBe(true);
  expect(summary.funnel[0].remaining).toBe(200);
  expect(summary.funnel.at(-1)?.remaining).toBe(3);
});

it('周五盘中回写的日线，在周六重启仍需核验，用收盘快照替换同一日期', async () => {
  vi.setSystemTime(new Date('2026-11-27T03:00:00Z'));
  const code = '600011',
    bars = sessions.map((d) => dailyRow(d, 10, 11, 9, 10, 100)!);
  await writeFetchedStocks([
    cachedStock({
      code,
      name: '华能国际',
      board: '主板',
      isST: false,
      latestDate: sessions[2],
      updatedAt: new Date().toISOString(),
      provider: 'tencent',
      bars,
    }),
  ]);
  expect((await readCachedStock(code))?.dailyProvisionalDate).toBe(sessions[2]);
  vi.setSystemTime(new Date('2026-11-28T03:00:00Z'));
  expect(needsDailySync(await getDailyCacheStatus(), sessions[2])).toBe(true);
  vi.stubGlobal('fetch', async () => new Response(null, { status: 503 }));
  expect(await stockDetails(code)).toMatchObject({ priceDate: null, dividendYieldPct: null });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    if (u.search.includes('sh000300')) return dayWire('sh000300', sessions);
    if (u.hostname !== 'qt.gtimg.cn') throw Error('意外请求');
    const q = Array<string>(48).fill('');
    q[1] = 'A';
    q[2] = code;
    q[3] = '10.6';
    q[4] = '10';
    q[5] = '10';
    q[6] = '101';
    q[30] = '20261127150000';
    q[33] = '11';
    q[34] = '9';
    q[37] = '1';
    return new Response('v_sh600011="' + q.join('~') + '";');
  });
  await warmDailyCache({ codes: [code] });
  const stock = await readCachedStock(code);
  expect(stock?.bars).toHaveLength(3);
  expect(stock?.bars.at(-1)?.close).toBe(10.6);
  expect(stock?.dailyProvisionalDate).toBeUndefined();
  expect((await getDailyCacheStatus()).pendingCloseCount).toBe(0);
});

it('官方包暂不可用时，批量快照覆盖完整绩优与蓝筹并集', async () => {
  vi.stubEnv('HITHINK_FINANCE_API_KEY', 'test');
  const quality = Array.from({ length: 240 }, (_, i) => String(603600 + i));
  const codes = [...new Set([...BLUECHIP_POOL_CODES, ...quality])];
  const bars = sessions.slice(0, 2).map((d) => dailyRow(d, 10, 11, 9, 10, 100)!);
  await writeFetchedStocks(
    codes.map((code) =>
      cachedStock({
        code,
        name: code,
        board: '主板',
        isST: false,
        latestDate: sessions[1],
        updatedAt: new Date().toISOString(),
        provider: 'tencent',
        bars,
      }),
    ),
  );
  const batches: number[] = [];
  let attempted = false;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    if (u.search.includes('sh000300')) return dayWire('sh000300', sessions);
    if (u.pathname.endsWith('/tickers/list'))
      return Response.json({ code: 0, data: { total: 1, item: [{ thscode: '600011.SH', name: '华能国际' }] } });
    if (u.pathname.endsWith('download-url')) {
      attempted = true;
      return new Response(null, { status: 503 });
    }
    if (u.searchParams.get('reportName') === 'RPT_LICO_FN_CPD') {
      const data =
        u.searchParams.get('columns') === 'REPORTDATE'
          ? [{ REPORTDATE: '2026-09-30' }]
          : quality.map((code) => ({
              SECURITY_CODE: code,
              SECURITY_NAME_ABBR: code,
              REPORTDATE: '2026-09-30',
              PARENT_NETPROFIT: 400000000,
            }));
      return Response.json({ success: true, code: 0, result: { data, pages: 1 } });
    }
    if (u.hostname !== 'qt.gtimg.cn') throw Error('意外的测试请求');
    const ids = u.pathname.slice(3).split(',');
    batches.push(ids.length);
    return new Response(
      ids
        .map((id) => {
          const q = Array<string>(48).fill('');
          q[1] = 'A';
          q[2] = id.slice(2);
          q[3] = '10.5';
          q[4] = '10';
          q[5] = '10';
          q[6] = '100';
          q[30] = '20261127150000';
          q[33] = '11';
          q[34] = '9';
          q[37] = '1';
          return 'v_' + id + '="' + q.join('~') + '";';
        })
        .join('\n'),
    );
  });
  await warmDailyCache();
  expect(attempted).toBe(true);
  expect(batches.reduce((total, n) => total + n, 0)).toBe(codes.length);
  expect(Math.max(...batches)).toBeLessThanOrEqual(80);
  expect(await getDailyCacheStatus()).toMatchObject({
    mode: 'http-fallback',
    freshCount: codes.length,
    lastError: expect.any(String),
    parquetReleaseDate: null,
  });
  expect((await readCachedStock(quality[239]))?.bars.at(-1)?.close).toBe(10.5);
});
