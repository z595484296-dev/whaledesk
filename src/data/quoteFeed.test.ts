import {it,expect,vi,afterEach} from 'vitest';
import {readDailySeries,readFrame} from './quoteFeed';
import {clientFrame} from './useQuoteFeed';
import { STOCK_MAP } from './aSharesData';
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});
it('在线 → 同口径真实缓存 → 恢复；重叠请求只取一次，原演示账本不变',async()=>{
 vi.useFakeTimers();const asset=STOCK_MAP['600011'],before=asset.bars.at(-1)!.close;
 const q:string[]=[];q[1]='华能国际';q[2]='600011';q[6]='100';q[30]='20261120150000';q[37]='1';
 const wire={data:{sh600011:{qt:{sh600011:q},qfqday:[['2026-11-19','7','7','8','6','100'],['2026-11-20','7','7.90','8','6','150']]}}};
 const fetcher=vi.fn().mockResolvedValue({ok:true,json:async()=>wire});vi.stubGlobal('fetch',fetcher);
 const [a,b]=await Promise.all([readFrame(asset.code),readFrame(asset.code)]);
 expect(fetcher).toHaveBeenCalledTimes(1);expect(a).toBe(b);expect(a.source).toBe('tencent');
 expect(a.stock.bars.at(-1)?.close).toBe(7.9);expect(a.stock.bars.at(-1)?.volume).toBe(15000);
vi.advanceTimersByTime(61000);fetcher.mockRejectedValueOnce(Error('offline')).mockRejectedValueOnce(Error('offline'));const fallback=await readFrame(asset.code);expect(fallback.stock).toBe(a.stock);expect(fallback.cached).toBe(true);expect(fallback.daily?.adjustment).toBe('qfq');
 vi.advanceTimersByTime(16000);expect((await readFrame(asset.code)).source).toBe('tencent');expect(asset.bars.at(-1)?.close).toBe(before);
});
it('不把错误证券的行情显示为当前标的；无样本时不借用其他股票',async()=>{
 const wrong={data:{sh601138:{qt:{sh601138:['','其他','600011']},day:[['2026-11-20',1,1,1,1,1]]}}};
 vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:true,json:async()=>wrong}));
 await expect(readFrame('601138','none')).rejects.toThrow();await expect(readFrame('abc')).rejects.toThrow();
});
it('上游只返回原始价时，拒绝冒充前复权；停牌记录不生成可成交行情',async()=>{
 const wire={data:{sz002274:{qt:{sz002274:['','华昌化工','002274']},day:[['2026-11-19',10,10,10,10,0],['2026-11-20',10,11,11,10,12]]}}};
 vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:true,json:async()=>wire}));
 await expect(readDailySeries('002274','qfq')).rejects.toThrow();
 const raw=await readDailySeries('002274','none');
 expect(raw).toMatchObject({instrument:'sz002274',adjustment:'none',volumeUnit:'share'});
 expect(raw.bars.map(b=>[b.volume,!!b.isSuspended])).toEqual([[0,true],[1200,false]]);
});


it('reports missing prices for a known symbol on first contact when the source is offline', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Error('offline')));
  await expect(readFrame('600900', 'none')).rejects.toThrow('真实行情');
});
it('宿主和直连均断网时，上次的宿主行情只能按缓存返回', async () => {
  vi.useFakeTimers();
  const stock = STOCK_MAP['600011'];
  const payload = { source: 'tencent', date: stock.bars.at(-1)!.date, stock, amount: null };
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json(payload)).mockRejectedValue(Error('offline'));
  vi.stubGlobal('fetch', fetcher);
  expect((await clientFrame(stock.code, 'none')).cached).toBeUndefined();
  vi.advanceTimersByTime(61000);
  expect(await clientFrame(stock.code, 'none')).toMatchObject({ cached: true, date: payload.date });
});

it('主域返回 WAF HTML 时走备用域，恢复后仍是同一证券的未复权日线',async()=>{
 const q=['','中国石化','600028'];
 const fetcher=vi.fn().mockResolvedValueOnce(new Response('<html>限流</html>')).mockResolvedValueOnce(Response.json({
   data:{sh600028:{qt:{sh600028:q},day:[['2026-11-27',5,5,5,5,2]]}}
 }));
 vi.stubGlobal('fetch',fetcher);
 const result=await readDailySeries('600028','none',2);
 expect(fetcher.mock.calls.map(c=>new URL(c[0]).hostname)).toEqual(['proxy.finance.qq.com','ifzq.gtimg.cn']);
 expect(result).toMatchObject({provider:'tencent',instrument:'sh600028',adjustment:'none'});
});
