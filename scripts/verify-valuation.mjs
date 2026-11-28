// Real upstream reads through the built plugin, with isolated host registrations.
import assert from 'node:assert/strict';
import {apply} from '../lib/host.js';
let handler;const registered=new Map();
const ctx={effect:f=>{f();},inject:(_,f)=>f({effect:g=>{g();},webServer:{register:c=>{handler=c.handler;return ()=>{};}},tools:{register:t=>{registered.set(t.name,t);return ()=>{};}},systemPrompt:{section:()=>()=>{},context:()=>()=>{}}})};
apply(ctx);
const call=async(code,date)=>{
 const params=new URLSearchParams({code,...(date?{date}:{})});let status,body;
 await handler({url:'/whaledesk-api/valuation?'+params,method:'GET',headers:{host:'127.0.0.1'}},{writeHead:s=>status=s,end:v=>body=JSON.parse(v)});
 assert.equal(status,200,JSON.stringify(body));
 const tool=await registered.get('whaledesk_valuation').execute({code,...(date?{date}:{})});assert.deepEqual(tool,body);
 console.log(code,date??'latest',body.record?.date,body.record?.close,body.record?.peTtm,body.record?.pbMrq,body.record?.sector,body.verification?.status);
 return body;
};
for(const code of ['601138','002274']){
 assert.equal((await call(code,'2026-09-02')).verification?.status,'match');
 assert.ok((await call(code)).record?.date);
}
for(const d of ['2026-08-26','2026-08-27','2026-08-28','2026-08-31','2026-09-01'])assert.equal((await call('002274',d)).verification?.status,'no-traded-bar');
assert.equal((await call('002274','2026-09-06')).record,null);

