import { afterEach, describe, expect, it, vi } from 'vitest';

const ids = ['sh000001', 'sz399001', 'sz399006', 'sh000688', 'sh000300'];
const core = ['sh000001', 'sz399006', 'sh000300'];

function mockFeed(day: (id: string) => Response, quoteResponse = (body: string) => new Response(body)) {
  const quotes = ids.map((id, i) => {
    const fields = Array<string>(38).fill('');
    fields[2] = id.slice(2);
    fields[3] = String(4000 + i);
    fields[32] = '-0.45';
    fields[37] = '570000';
    return `v_${id}="${fields.join('~')}";`;
  }).join('\n');
  const fetchMock = vi.fn(async (url: string) => {
    if (url === 'https://qt.gtimg.cn/q=' + ids.join(',')) return quoteResponse(quotes);
    const id = core.find(code => url === `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${code},day,,,30,`);
    if (!id) throw Error('未预期的行情地址');
    return day(id);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function dailyResponse(id: string, closes: unknown[], code = id.slice(2)) {
  const day = closes.map((close, i) => [`2026-10-${String(i + 1).padStart(2, '0')}`, '3900', close]);
  return Response.json({ data: { [id]: { qt: { [id]: ['', '', code] }, day } } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('大盘报价与收盘走势', () => {
  it('保留五个指数的顺序和报价，只给三个核心指数附上各自的收盘序列', async () => {
    const fetchMock = mockFeed(id => dailyResponse(id, [String(3800 + ids.indexOf(id)), '4012.25', '4020']));
    const { readIndices } = await import('./marketIndices');
    const rows = await readIndices();
    expect(rows.map(row => row.code)).toEqual(ids.map(id => id.slice(2)));
    expect(fetchMock).toHaveBeenCalledTimes(4);
    rows.forEach((row, i) => {
      expect(row).toMatchObject({ source: 'tencent', price: 4000 + i, changePct: -0.45, amountBillion: 57 });
      expect(row.trend).toEqual(core.includes(ids[i]) ? [3800 + i, 4012.25, 4020] : undefined);
    });
  });

  it('单个日 K 请求失败时仍保留该指数报价和其他指数的真实走势', async () => {
    mockFeed(id => {
      if (id === core[0]) throw new Error('连接超时');
      return dailyResponse(id, ['3998.5', '4008.5']);
    });
    const { readIndices } = await import('./marketIndices');
    const rows = await readIndices();
    expect(rows).toHaveLength(5);
    expect(rows[0]).toMatchObject({ price: 4000, changePct: -0.45 });
    expect(rows[0].trend).toBeUndefined();
    expect(rows[2].trend).toEqual([3998.5, 4008.5]);
    expect(rows[4].trend).toEqual([3998.5, 4008.5]);
  });

  it('单只报价缺失时标记快照，即使当天走势成功也不混用', async () => {
    mockFeed(id => dailyResponse(id, [4000, 4001]), body => new Response(body.split('\n').slice(1).join('\n')));
    const { readIndices } = await import('./marketIndices');
    const rows = await readIndices();
    expect(rows[0].source).toBe('unavailable');
    expect(rows[0].trend).toBeUndefined();
    expect(rows[2]).toMatchObject({ source: 'tencent', trend: [4000, 4001] });
  });

  it('成交额缺失的报价回退整行，真实零成交额仍可保留', async () => {
    mockFeed(id => dailyResponse(id, [4000, 4001]), body =>
      new Response(body.replace('570000', '').replace('570000', '0')));
    const { readIndices } = await import('./marketIndices');
    const rows = await readIndices();
    expect(rows[0].source).toBe('unavailable');
    expect(rows[0].trend).toBeUndefined();
    expect(rows[1]).toMatchObject({ source: 'tencent', amountBillion: 0 });
  });

  it('整批报价失败时五个快照均丢弃独立返回的真实走势', async () => {
    mockFeed(id => dailyResponse(id, [4000, 4001]), () => new Response(null, { status: 503 }));
    const { readIndices } = await import('./marketIndices');
    const rows = await readIndices();
    expect(rows).toHaveLength(5);
    expect(rows.every(row => row.source === 'unavailable' && row.price === null && row.trend === undefined)).toBe(true);
  });

  it('拒绝代码错配和有效点不足的走势，只接纳有限正收盘价', async () => {
    mockFeed(id => {
      if (id === core[0]) return dailyResponse(id, [4100, 4150], '999999');
      if (id === core[1]) return dailyResponse(id, [0, -1, 'Infinity', null, true, '4100']);
      return dailyResponse(id, ['4012.5', '无数据', 4020]);
    });
    const { readIndices } = await import('./marketIndices');
    const rows = await readIndices();
    expect(rows[0].trend).toBeUndefined();
    expect(rows[2].trend).toBeUndefined();
    expect(rows[4].trend).toEqual([4012.5, 4020]);
  });
});
