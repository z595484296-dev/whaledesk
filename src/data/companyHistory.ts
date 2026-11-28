import {marketCode} from './quoteFeed';

const cn='https://www.cninfo.com.cn';
const staticCn='https://static.cninfo.com.cn/';
const em='https://datacenter-web.eastmoney.com/api/data/v1/get';
const isAnnual=(d:string)=>/^\d{4}-12-31$/.test(d);
const date=(v:unknown)=>typeof v==='string'&&/^\d{4}-\d\d-\d\d/.test(v)?v.slice(0,10):'';
export const shDay=(timestamp:number)=>new Date(timestamp+8*3600_000).toISOString().slice(0,10);

export interface CompanyNotice { id:string; code:string; title:string; published:string; url:string }
export interface PublishedAnnual { period:string; published:string; profit:number; notice:CompanyNotice }
export interface PublishedGuidance { period:string; published:string; low:number; high:number; notice:CompanyNotice }
export interface CompanyHistory {
 code:string; source:'cninfo+eastmoney'; through:string;
 reports:CompanyNotice[]; guidanceNotices:CompanyNotice[]; riskNotices:CompanyNotice[];
 annual:PublishedAnnual[]; guidance:PublishedGuidance[];
 annualGaps:{period:string;published:string;reason:string}[];
}

type RawRow=Record<string,unknown>;
const yearOf=(n:CompanyNotice)=>n.title.match(/(20\d{2})\s*年(?:度|年度|年年度|年报)?/)?.[1];
const corrected=(t:string)=>/修订|更正|更新后|补充公告/.test(t);
const reportTitle=(t:string)=>/年度报告/.test(t)&&!/问询|预约|披露提示|主要经营数据/.test(t);
const guidanceTitle=(t:string)=>/年度业绩(?:预告|预增|预减|预亏|预盈)|全年业绩预告/.test(t)&&!/半年度|上半年/.test(t);

function stableNumber(v:unknown):v is number {return typeof v==='number'&&Number.isFinite(v);}
function one<T>(arr:T[], key:(a:T)=>string){const unique=new Map(arr.map(a=>[key(a),a]));return unique.size===1?[...unique.values()][0]:undefined;}
export function buildCompanyHistory(code:string,through:string,reports:CompanyNotice[],guidanceNotices:CompanyNotice[],riskNotices:CompanyNotice[],profits:RawRow[],forecasts:RawRow[]):CompanyHistory{
 const clean=(ls:CompanyNotice[])=>ls.filter(n=>n.code===code&&n.published<=through).sort((a,b)=>a.published.localeCompare(b.published)||a.id.localeCompare(b.id));
 reports=clean(reports).filter(n=>reportTitle(n.title));
 guidanceNotices=clean(guidanceNotices);
 riskNotices=clean(riskNotices);
 const annual:PublishedAnnual[]=[],guidance:PublishedGuidance[]=[],annualGaps:CompanyHistory['annualGaps']=[];
 const periods=[...new Set(reports.map(yearOf).filter((y):y is string=>!!y))].sort();
 for(const y of periods){
   const period=y+'-12-31', ns=reports.filter(n=>yearOf(n)===y);
   const first=ns.find(n=>!corrected(n.title));
   const published=first?.published??ns[0]!.published;
   const matched=profits.filter(r=>r.SECURITY_CODE===code&&date(r.REPORTDATE)===period&&date(r.NOTICE_DATE)===published&&date(r.UPDATE_DATE)===published&&stableNumber(r.PARENT_NETPROFIT));
   const row=one(matched,r=>String(r.PARENT_NETPROFIT));
   if(!first||ns.some(n=>corrected(n.title))||!row){
     annualGaps.push({period,published,reason:'原始披露时点的归母净利润未确认'});continue;
   }
   const evidence=ns.find(n=>n.published===published&&n.title.includes('摘要'))??first;
   annual.push({period,published,profit:row.PARENT_NETPROFIT as number,notice:evidence});
   const eligible=guidanceNotices.filter(n=>yearOf(n)===y&&guidanceTitle(n.title)&&n.published<published);
   const last=eligible.at(-1);
   if(!last)continue;
   const values=forecasts.filter(r=>r.SECURITY_CODE===code&&isAnnual(date(r.REPORT_DATE))&&date(r.REPORT_DATE)===period&&date(r.NOTICE_DATE)===last.published&&r.PREDICT_FINANCE_CODE==='004'&&stableNumber(r.PREDICT_AMT_LOWER)&&stableNumber(r.PREDICT_AMT_UPPER)&&(r.PREDICT_AMT_LOWER as number)<=(r.PREDICT_AMT_UPPER as number));
   const f=one(values,r=>String(r.PREDICT_AMT_LOWER)+':'+String(r.PREDICT_AMT_UPPER));
   if(f)guidance.push({period,published:last.published,low:f.PREDICT_AMT_LOWER as number,high:f.PREDICT_AMT_UPPER as number,notice:last});
 }
 return {code,source:'cninfo+eastmoney',through,reports,guidanceNotices,riskNotices,annual,guidance,annualGaps};
}

/** Profit is usable strictly after disclosure date; never fall back past a newer published but unverified report. */
export function annualProfitBefore(history:CompanyHistory|undefined,day:string):number|null{
 if(!history||day>history.through)return null;
 const newest=history.annual.filter(a=>a.published<day).at(-1);
 if(!newest||history.annualGaps.some(g=>g.published<day&&g.period>=newest.period))return null;
 return newest.profit;
}
export function compareCompanyGuidance(history:CompanyHistory){
 return history.annual.flatMap(actual=>{
   const forecast=history.guidance.find(f=>f.period===actual.period&&f.published<actual.published);
   if(!forecast||forecast.high===0)return [];
   const relativeToUpperPct=(actual.profit-forecast.high)/Math.abs(forecast.high)*100;
   return [{...actual,forecast,relativeToUpperPct,position:actual.profit>forecast.high?'above':actual.profit<forecast.low?'below':'inside'}];
 });
}

async function json(url:string,init?:RequestInit){
 const r=await fetch(url,{...init,signal:AbortSignal.timeout(8000)});
 if(!r.ok)throw Error('历史披露数据源请求失败');
 return await r.json();
}
const cnPost=(path:string,form:Record<string,string>)=>json(cn+path,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded','referer':cn+'/'},body:new URLSearchParams(form)});
async function notices(code:string,org:string,from:string,through:string,category:string,keyword='',firstPage=false){
 const all=new Map<string,CompanyNotice>();
 for(let page=1;page<=8;page++){
   const j=await cnPost('/new/hisAnnouncement/query',{pageNum:String(page),pageSize:'30',column:code.startsWith('6')?'sse':'szse',tabName:'fulltext',stock:code+','+org,category,searchkey:keyword,seDate:from+'~'+through,sortName:'time',sortType:'desc',isHLtitle:'false'});
   if(!j||typeof j.hasMore!=='boolean'||(j.announcements===null&&j.totalRecordNum!==0))throw Error('巨潮公告响应无效');
   for(const a of j.announcements??[]){
     const path=String(a.adjunctUrl??''), id=path.match(/^finalpage\/\d{4}-\d\d-\d\d\/(\d+)\.pdf$/i)?.[1];
     if(a.secCode!==code||!id||!Number.isFinite(a.announcementTime)||typeof a.announcementTitle!=='string')continue;
     const published=shDay(a.announcementTime);
     if(published>=from&&published<=through)all.set(id,{id,code,title:a.announcementTitle.replace(/<[^>]*>/g,''),published,url:staticCn+path});
   }
   if(firstPage||!j.hasMore)return [...all.values()];
 }
 throw Error('公告窗口超出一次查询上限，请缩小日期范围');
}
async function orgFor(code:string){
 const matches=await cnPost('/new/information/topSearch/query',{keyWord:code,maxNum:'5'});
 const row=Array.isArray(matches)&&matches.find(x=>x.code===code&&x.category==='A股'&&/^\d+$/.test(x.orgId));
 if(!row)throw Error('巨潮未找到对应 A 股证券');
 return String(row.orgId);
}
const noticeCache=new Map<string,{until:number;value:Promise<CompanyNotice[]>}>();
export async function readCompanyAnnouncements(code:string,kind:'recent'|'annual'='recent'){
 if(!marketCode(code))throw Error('请输入有效的 A 股代码');
 const through=shDay(Date.now()),from=String(Number(through.slice(0,4))-(kind==='annual'?3:1))+'-01-01';
 const key=[code,kind,through].join(':');const hit=noticeCache.get(key);
 if(hit&&hit.until>Date.now())return {code,kind,source:'巨潮资讯',through,items:await hit.value};
 const value=orgFor(code).then(org=>notices(code,org,from,through,kind==='annual'?'category_ndbg_szsh;':'','',true))
 .then(rows=>rows.sort((a,b)=>b.published.localeCompare(a.published)||b.id.localeCompare(a.id)))
 .catch(e=>{noticeCache.delete(key);throw e;});
 if(noticeCache.size>=96)noticeCache.delete(noticeCache.keys().next().value!);
 noticeCache.set(key,{until:Date.now()+120000,value});return {code,kind,source:'巨潮资讯',through,items:await value};
}
async function rows(code:string,from:string,forecast:boolean){
 const column=forecast?'REPORT_DATE':'REPORTDATE';
 const columns=forecast?'SECURITY_CODE,REPORT_DATE,NOTICE_DATE,PREDICT_FINANCE_CODE,PREDICT_AMT_LOWER,PREDICT_AMT_UPPER':'SECURITY_CODE,REPORTDATE,NOTICE_DATE,UPDATE_DATE,PARENT_NETPROFIT';
 const query={reportName:forecast?'RPT_PUBLIC_OP_NEWPREDICT':'RPT_LICO_FN_CPD',columns,filter:`(SECURITY_CODE="${code}")(${column}>='${from}')`,sortColumns:column,sortTypes:'-1',pageSize:'100',pageNumber:'1'};
 const j=await json(em+'?'+new URLSearchParams(query));
 if(j?.success!==true||!j.result||(j.result.pages??0)>1)throw Error('历史财务数据未完整返回');
 if(j.result.count===0)return [];
 if(!Array.isArray(j.result.data))throw Error('历史财务数据格式异常');
 return j.result.data as RawRow[];
}
const cache=new Map<string,{expires:number;promise:Promise<CompanyHistory>}>();
export function readCompanyHistory(code:string,through=shDay(Date.now())){
 if(!marketCode(code)||!/^20\d{2}-\d\d-\d\d$/.test(through))throw Error('历史数据证券或截止日期无效');
 const key=code+':'+through, cached=cache.get(key);
 if(cached&&cached.expires>Date.now())return cached.promise;
 const promise=(async()=>{
   const from=String(Number(through.slice(0,4))-4)+'-01-01';
   const org={orgId:await orgFor(code)};
   const [reports,forecasts,risk,profits,values]=await Promise.all([
     notices(code,org.orgId,from,through,'category_ndbg_szsh;'),
     notices(code,org.orgId,from,through,'category_yjygjxz_szsh;'),
     notices(code,org.orgId,from,through,'','风险警示'),
     rows(code,from,false),rows(code,from,true)
   ]);
   return buildCompanyHistory(code,through,reports,forecasts,risk,profits,values);
 })().catch(e=>{cache.delete(key);throw e;});
 if(cache.size>=64)cache.delete(cache.keys().next().value!);
 cache.set(key,{expires:Date.now()+300_000,promise});return promise;
}

