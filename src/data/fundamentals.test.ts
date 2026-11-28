import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readConsensusProfiles, readDividendYields } from './fundamentals';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wd-facts-'));
  vi.stubEnv('WHALEDESK_DAILY_CACHE_DIR', dir);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const page = (data: unknown[], pages = 1) => Response.json({ code: 0, success: true, result: { pages, data } });
const refDate = '2026-11-27',
  code = '600519';
it('按除息日取过去365天，区分明确无分红、无收盘价和查询失败', async () => {
  const fetcher = vi.fn().mockRejectedValue(Error('离线'));
  const result = await readDividendYields(
    [code, '000001', '600011', '600900'],
    { [code]: 20, '000001': 8, '600900': 12 },
    {
      [code]: [
        { exDate: '2025-11-27', dividendPerShare: 9 },
        { exDate: '2025-11-28', dividendPerShare: 0.25 },
        { exDate: refDate, dividendPerShare: 0.5 },
        { exDate: '2026-11-28', dividendPerShare: 10 },
      ],
      '000001': [],
      '600011': [],
    },
    { refDate, fetcher },
  );
  expect(result).toEqual({ [code]: 3.75, '000001': 0, '600011': null, '600900': null });
  expect(fetcher).toHaveBeenCalledOnce();
});
it('东财分红翻页、过滤实施状态及未来日期，每十股税前现金除以十', async () => {
  const row = {
    SECURITY_CODE: code,
    EX_DIVIDEND_DATE: '2026-08-10 00:00:00',
    ASSIGN_PROGRESS: '实施分配',
    PRETAX_BONUS_RMB: '4.55',
  };
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      page(
        [
          row,
          { ...row, ASSIGN_PROGRESS: '董事会预案' },
          { ...row, EX_DIVIDEND_DATE: '2025-10-01' },
          { ...row, EX_DIVIDEND_DATE: '2026-12-01' },
        ],
        2,
      ),
    )
    .mockResolvedValueOnce(page([row, { ...row, EX_DIVIDEND_DATE: '2026-03-01', PRETAX_BONUS_RMB: 2 }], 2));
  const result = await readDividendYields([code, '000001'], { [code]: 10, '000001': 5 }, {}, { fetcher, refDate });
  expect(result).toEqual({ [code]: 6.55, '000001': 0 });
  expect(new URL(fetcher.mock.calls[0][0]).searchParams.get('filter')).toContain('EX_DIVIDEND_DATE');
  expect(new URL(fetcher.mock.calls[1][0]).searchParams.get('pageNumber')).toBe('2');
});
it('失败或部分分页不能认定零股息，缺失金额不能冒充零', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValueOnce(
      page([
        { SECURITY_CODE: code, ASSIGN_PROGRESS: '实施分配', EX_DIVIDEND_DATE: refDate, PRETAX_BONUS_RMB: null },
      ]),
    )
    .mockResolvedValueOnce(page([], 2))
    .mockRejectedValueOnce(Error('中断'));
  for (let i = 0; i < 2; i++)
    expect((await readDividendYields([code], { [code]: 10 }, {}, { fetcher, refDate }))[code]).toBeNull();
});
it('一致预期校验实际和预测年度，并保留覆盖、目标价和去重后的概念，缓存六小时', async () => {
  const row = {
    SECURITY_CODE: code,
    YEAR_MARK1: 'A',
    YEAR_MARK2: 'E',
    YEAR1: '2025',
    YEAR2: 2026,
    EPS1: 2,
    EPS2: 2.5,
    RATING_ORG_NUM: '4',
    RATING_BUY_NUM: 3,
    RATING_ADD_NUM: 1,
    DEC_AIMPRICEMIN: '10.2',
    DEC_AIMPRICEMAX: 12,
    INDUSTRY_BOARD: ' 银行 ',
    CONCEPTINDEX_BOARD: '央企_, 金融_,央企_, ,_',
  };
  const fetcher = vi
    .fn()
    .mockImplementation(async () =>
      page([
        row,
        { ...row, SECURITY_CODE: '000001', EPS1: 0 },
        { ...row, SECURITY_CODE: '600011', YEAR_MARK1: 'E' },
        { ...row, SECURITY_CODE: '600900', EPS2: null },
      ]),
    );
  const now = Date.now();
  const result = await readConsensusProfiles([code, '000001', '600011', '600900'], { dir, fetcher, now });
  expect(result[code]).toMatchObject({
    consensusGrowthPct: 25,
    ratingOrgNum: 4,
    ratingBuyNum: 3,
    ratingAddNum: 1,
    targetPriceMin: 10.2,
    targetPriceMax: 12,
    epsActualYear: 2025,
    epsForecastYear: 2026,
    epsForecast: 2.5,
    industry: '银行',
    concepts: ['央企', '金融'],
  });
  for (const c of ['000001', '600011', '600900']) expect(result[c].consensusGrowthPct).toBeNull();
  vi.resetModules();
  const fresh = await import('./fundamentals');
  expect((await fresh.readConsensusProfiles([code], { dir, fetcher, now: now + 100 }))[code]).toEqual(
    result[code],
  );
  expect(fetcher).toHaveBeenCalledOnce();
  await fresh.readConsensusProfiles([code], { dir, fetcher, now: now + 21600000 });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('分红按参考日验证覆盖，陈旧官方包回退东财，成功的无分红结果可离线复用', async () => {
  const { saveDividends, coveredDividends } = await import('../plugin/dividendCache');
  await saveDividends('parquet', '2026-11-26', { [code]: [] }, dir);
  expect(await coveredDividends(refDate, dir)).toEqual({});
  const fetcher = vi.fn().mockResolvedValueOnce(page([]));
  const options = { dir, fetcher, refDate };
  expect((await readDividendYields([code], { [code]: 10 }, undefined, options))[code]).toBe(0);
  expect((await readDividendYields([code], { [code]: 10 }, undefined, options))[code]).toBe(0);
  expect(fetcher).toHaveBeenCalledOnce();
  expect(await coveredDividends('2026-11-28', dir)).toEqual({});
});
