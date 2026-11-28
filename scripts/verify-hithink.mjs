import assert from 'node:assert/strict';
import {apply} from '../lib/host.js';
let tool;
const ctx={effect:f=>{f();},inject:(_,f)=>f({effect:g=>{g();},webServer:{register:()=>()=>{}},tools:{register:t=>{if(t.name==='whaledesk_hithink')tool=t;return ()=>{};}},systemPrompt:{section:()=>()=>{},context:()=>()=>{}}})};
apply(ctx);
const call=async args=>{const data=await tool.execute(args);assert.ok(!data.error,data.error);return data;};
const range={start:'2026-08-25',end:'2026-09-02'};
const cal=await call({kind:'calendar',...range});assert.equal(cal.withinReportedRange,true);assert.equal(cal.days.length,7);
for(const [code,close,length] of [['601138',61.80,7],['002274',7.12,2]]){
  const daily=await call({kind:'daily',code,...range}),snap=await call({kind:'snapshot',code});
  assert.ok(snap.price>0);assert.equal(daily.bars.length,length);assert.equal(daily.bars.at(-1).date,range.end);assert.equal(daily.bars.at(-1).close,close);
  assert.ok(daily.bars.every(b=>cal.days.includes(b.date)));
  console.log(code,'last snapshot',snap.price,'historical close',close,'missing',cal.days.filter(d=>!daily.bars.some(b=>b.date===d)).join(',')||'none');
}
const b=await call({kind:'breadth'});assert.ok(Number.isInteger(b.limitUp));console.log(b.date,'limitUp',b.limitUp,'opened',b.opened);
