import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn<typeof fetch>();
const row = (code: string, patch: Record<string, unknown> = {}) => ({
  SECURITY_CODE: code, SECURITY_NAME_ABBR: '样本', REPORTDATE: '2026-09-30 00:00:00',
  NOTICE_DATE: '2026-10-20', PARENT_NETPROFIT: 400_000_000, SJLTZ: 8, YSTZ: 5, WEIGHTAVG_ROE: 6, ...patch,
});
function page(data: unknown[], pages = 1) {
  return Response.json({ success: true, code: 0, result: { data, pages } });
}
const query = (call: number) => new URL(String(fetchMock.mock.calls[call][0])).searchParams;

describe('东方财富批量财报与全 A 绩优池', () => {
  beforeEach(() => {
    vi.resetModules();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('区分四个报告期，固定蓝筹预设含 60 个独立代码', async () => {
    const { BLUECHIP_POOL_CODES, formatReportLabel } = await import('./financialPool');
    expect(new Set(BLUECHIP_POOL_CODES).size).toBe(60);
    expect(['2026-03-31', '2026-06-30', '2026-09-30', '2025-12-31'].map(formatReportLabel))
      .toEqual(['2026Q1', '2026H1', '2026Q3', '2025年报']);
  });

  it('过滤输入和越界回包，按报告期和公告日保留最新版，五分钟后重新读取', async () => {
    const { readFinancialSnapshots } = await import('./financialPool');
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(page([
      row('600011'), row('600011', { NOTICE_DATE: '2026-10-25', SJLTZ: '12.5' }),
      row('600011', { REPORTDATE: '2026-06-30', NOTICE_DATE: '2026-11-01' }), row('600900'),
    ]));
    const result = await readFinancialSnapshots(['600011', '600011', '830001', 'bad']);
    expect(Object.keys(result)).toEqual(['600011']);
    expect(result['600011']).toMatchObject({ reportLabel: '2026Q3', noticeDate: '2026-10-25', profitYoyPct: 12.5 });
    expect(Object.fromEntries(query(0))).toMatchObject({
      reportName: 'RPT_LICO_FN_CPD', filter: '(SECURITY_CODE in ("600011"))',
      sortColumns: 'REPORTDATE,NOTICE_DATE', sortTypes: '-1,-1', pageSize: '200',
    });
    expect(await readFinancialSnapshots(['600011'])).toEqual(result);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(300_001);
    fetchMock.mockResolvedValueOnce(page([row('600011', { SJLTZ: 14 })]));
    expect((await readFinancialSnapshots(['600011']))['600011'].profitYoyPct).toBe(14);
  });

  it('缺值、非数和布尔值均保留为 null，真实零值保留为零', async () => {
    const { readFinancialSnapshots } = await import('./financialPool');
    fetchMock.mockResolvedValueOnce(page([row('000725', { PARENT_NETPROFIT: ' ', SJLTZ: '--', YSTZ: false,
      WEIGHTAVG_ROE: '0', NOTICE_DATE: null }), row('000333', { PARENT_NETPROFIT: null, SJLTZ: 'Infinity' })]));
    const result = await readFinancialSnapshots(['000725', '000333']);
    expect(result['000725']).toMatchObject({ parentNetProfit: null, profitYoyPct: null, revenueYoyPct: null,
      roePct: 0, noticeDate: null });
    expect(result['000333']).toMatchObject({ parentNetProfit: null, profitYoyPct: null });
  });

  it('每批最多 30 个代码，首屏漏掉的股票可以从后续页取得', async () => {
    const { BLUECHIP_POOL_CODES, readFinancialSnapshots } = await import('./financialPool');
    const codes = [...BLUECHIP_POOL_CODES.slice(0,30), '600000'];
    fetchMock.mockResolvedValueOnce(page(codes.slice(0, 29).map(code => row(code)), 2))
      .mockResolvedValueOnce(page([row(codes[29])], 2)).mockResolvedValueOnce(page([row(codes[30])]));
    expect(Object.keys(await readFinancialSnapshots(codes))).toHaveLength(31);
    expect(query(0).get('filter')?.match(/"\d{6}"/g)).toHaveLength(30);
    expect(query(1).get('pageNumber')).toBe('2');
    expect(query(2).get('filter')).toBe('(SECURITY_CODE in ("600000"))');
  });

  it('按最新期、利润规模和业绩门槛过滤，排除北交所并统计截取前家数', async () => {
    const { readQualityStockPool } = await import('./financialPool');
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(page([{ REPORTDATE: '2026-09-30' }]))
      .mockResolvedValueOnce(page([row('830001'), row('600011'), row('600900', { PARENT_NETPROFIT: 9e8 }),
        row('600886', { SJLTZ: null }), row('600023', { YSTZ: -1 }), row('600660', { WEIGHTAVG_ROE: 1 }),
        row('000333', { REPORTDATE: '2026-06-30' }), row('600887', { PARENT_NETPROFIT: 299_999_999 })], 2))
      .mockResolvedValueOnce(page([row('600011'), row('601398', { PARENT_NETPROFIT: 300_000_000 })], 2));
    const result = await readQualityStockPool({ limit: 2, minProfitGrowthPct: 8, minRevenueGrowthPct: 5, minRoePct: 6 });
    expect(query(0).get('pageSize')).toBe('1');
    const filter = query(1).get('filter');
    for (const condition of ["(REPORTDATE='2026-09-30')", '(PARENT_NETPROFIT>0)', '(PARENT_NETPROFIT>=300000000)',
      '(SJLTZ>=8)', '(YSTZ>=5)', '(WEIGHTAVG_ROE>=6)']) expect(filter).toContain(condition);
    expect(result).toMatchObject({ codes: ['600900', '600011'], reportLabel: '2026Q3', totalMatched: 3 });
    expect(Object.keys(result.financials).sort()).toEqual([...result.codes].sort());
    expect(result.financials['600011'].source).toBe('eastmoney');
    const many = Array.from({ length: 70 }, (_, i) => row(String(600000 + i)));
    fetchMock.mockResolvedValueOnce(page(many)).mockResolvedValueOnce(page(many));
    expect((await readQualityStockPool()).codes).toHaveLength(36);
    expect((await readQualityStockPool({ limit: 100, excludeLoss: false })).codes).toHaveLength(70);
    expect(query(4).get('filter')).not.toContain('(PARENT_NETPROFIT>0)');
    expect(query(4).get('filter')).toContain('(PARENT_NETPROFIT>=300000000)');
    vi.advanceTimersByTime(600_001);
    fetchMock.mockResolvedValueOnce(page([{ REPORTDATE: '2026-12-31' }])).mockResolvedValueOnce(page([]));
    expect(await readQualityStockPool()).toMatchObject({ reportLabel: '2026年报', totalMatched: 0, codes: [] });
  });

  it('请求失败、错误回包和排名分页中断均抛错', async () => {
    const { readFinancialSnapshots, readQualityStockPool } = await import('./financialPool');
    fetchMock.mockRejectedValueOnce(Error('网络断开'));
    await expect(readFinancialSnapshots(['600011'])).rejects.toThrow('网络断开');
    fetchMock.mockResolvedValueOnce(Response.json({ success: false, result: null }));
    await expect(readQualityStockPool()).rejects.toThrow();
    fetchMock.mockResolvedValueOnce(page([{ REPORTDATE: '2026-09-30' }]))
      .mockResolvedValueOnce(page([row('600011')], 2)).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(readQualityStockPool()).rejects.toThrow('503');
  });
});
