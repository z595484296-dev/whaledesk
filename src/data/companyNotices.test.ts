import {afterEach,expect,it,vi} from 'vitest';
import {readCompanyAnnouncements} from './companyHistory';
afterEach(()=>vi.unstubAllGlobals());
it('按股票和公告类别查巨潮；只接受当前股票的真实 PDF，缓存不混用',async()=>{
 const org=[{code:'600519',category:'A股',orgId:'1234'}];
 const a={secCode:'600519',adjunctUrl:'finalpage/2025-03-31/1234.PDF',announcementTime:Date.parse('2025-03-31T00:00:00+08:00'),announcementTitle:'2024年年度报告'};
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-03'));
 try{const f=vi.fn(async (url:string,init:RequestInit)=>({ok:true,json:async()=>url.includes('topSearch')?org:{hasMore:true,announcements:[a,{...a,secCode:'601138'},{...a,adjunctUrl:'https://wrong.example/file.pdf'}].map(n=>({...n,announcementTitle:String(init.body).includes('ndbg')?'年度报告':'最新公告'}))}}));vi.stubGlobal('fetch',f);
 const annual=await readCompanyAnnouncements('600519','annual'),recent=await readCompanyAnnouncements('600519','recent');expect(annual.items).toHaveLength(1);expect(annual.items[0]!.url).toBe('https://static.cninfo.com.cn/'+a.adjunctUrl);expect(recent.items[0]!.title).toBe('最新公告');expect((await readCompanyAnnouncements('600519','recent')).items).toEqual(recent.items);expect(f).toHaveBeenCalledTimes(4);
 }finally{vi.useRealTimers();}
});
it('上游失败不生成演示公告；支持重新查询',async()=>{const f=vi.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValue({ok:true,json:async()=>[{code:'000001',category:'A股',orgId:'123'}]}).mockResolvedValueOnce(undefined);vi.stubGlobal('fetch',f);await expect(readCompanyAnnouncements('000001')).rejects.toThrow();f.mockReset().mockResolvedValueOnce({ok:true,json:async()=>[{code:'000001',category:'A股',orgId:'123'}]}).mockResolvedValueOnce({ok:true,json:async()=>({hasMore:false,announcements:[],totalRecordNum:0})});expect((await readCompanyAnnouncements('000001')).items).toEqual([]);});

