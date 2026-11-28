import {afterEach,expect,it,vi} from 'vitest';
import {hithinkQuery, resolveHithinkApiKey} from './hithink';
afterEach(()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();});
function upstream(j:unknown){
  vi.stubEnv('HITHINK_FINANCE_API_KEY','test-only');
  return vi.stubGlobal('fetch',vi.fn(async()=>({ok:true,json:async()=>j})));
}
it('拒绝错股票和业务拒绝，不降级成演示数据',async()=>{
  upstream({code:0,data:{item:[{thscode:'002274.SZ',last_price:7.12}]}});
  await expect(hithinkQuery({kind:'snapshot',code:'601138'})).rejects.toThrow('指定证券');
  upstream({code:2004,data:null});await expect(hithinkQuery({kind:'breadth'})).rejects.toThrow('2004');
});
it('历史日期不能用最新市场宽度替代，错误日期不发请求',async()=>{
  upstream({});await expect(hithinkQuery({kind:'breadth',end:'2026-08-25'})).rejects.toThrow('历史日期');
  await expect(hithinkQuery({kind:'calendar',start:'2026-02-30',end:'2026-03-01'})).rejects.toThrow('日期无效');
  expect(fetch).not.toHaveBeenCalled();
});
it('空序列不生成交易或填价，密钥仅在官方 HTTPS 请求头中',async()=>{
  upstream({code:0,data:{item:[]}});
  const out=await hithinkQuery({kind:'daily',code:'601138',start:'2026-09-05',end:'2026-09-06'});
  expect(out).toMatchObject({bars:[],adjustment:'none'});
  expect(fetch).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/fuyao\.aicubes\.cn\/api\/a-share\/prices\/historical\?/),expect.objectContaining({redirect:'error',headers:{'X-api-key':'test-only'}}));
});
it('显式置空环境变量时视为未加载，不越权读取外部密钥',()=>{
  vi.stubEnv('HITHINK_FINANCE_API_KEY','');
  expect(resolveHithinkApiKey()).toBeUndefined();
  vi.stubEnv('HITHINK_FINANCE_API_KEY','  live-key  ');
  expect(resolveHithinkApiKey()).toBe('live-key');
});
