import {build} from 'esbuild';
import {resolve,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const dir=dirname(fileURLToPath(import.meta.url));
const out=await build({stdin:{resolveDir:resolve(dir,'..'),contents:`
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {captureDailyBacktest,replayDailyBacktest} from './src/engine/dailyBacktest';
import {readFrame} from './src/data/quoteFeed';
import {INITIAL_STRATEGIES} from './src/data/initialState';
const output=process.argv[2];if(!output)throw Error('Usage: node scripts/verify-daily-backtest.mjs <output-dir>');
await mkdir(output,{recursive:true});
const path=join(output,'daily-snapshot.json');
const snapshot=process.argv.includes('--replay')?JSON.parse(await readFile(path,'utf8')):await captureDailyBacktest(['601138','002274']);
const wire=JSON.stringify(snapshot);
if(!process.argv.includes('--replay'))await writeFile(path,wire);
const template=INITIAL_STRATEGIES[0];
const baseline={...template,id:'daily-box-price-v1',name:'日 K 价格形态（无财务筛选）',rules:{...template.rules,industries:[],excludeST:false,excludeLoss:false}};
const dates=['2026-08-26','2026-08-27','2026-08-28','2026-08-31','2026-09-01'];
const raw=new Map(snapshot.securities.map(s=>[s.instrument.slice(2),new Map(s.bars.map(b=>[b.date,b]))]));
const cal=snapshot.benchmark.bars.filter(b=>b.date<=snapshot.closedThrough).map(b=>b.date);
const sha=s=>createHash('sha256').update(s).digest('hex');
const official=replayDailyBacktest(snapshot,baseline,{rangeKey:'1y'});
const hc=official.coverage.find(s=>s.code==='002274');
assert.deepEqual(hc.missing.filter(d=>d>='2026-08-25'&&d<='2026-09-02'),dates);
assert.ok(cal.includes('2026-08-25')&&dates.every(d=>cal.includes(d))&&cal.includes('2026-09-02'));
assert.ok(raw.get('601138').has('2026-08-26')&&raw.get('002274').has('2026-09-02'));
assert.deepEqual(replayDailyBacktest(JSON.parse(wire),baseline,{rangeKey:'1y'}),official);
const sameBar=(b,c)=>['open','high','low','close','volume'].every(key=>b[key]===c[key]);
let overlap=[];
if(process.argv.includes('--replay')){
 const verified=JSON.parse(await readFile(join(output,'report.json'),'utf8'));
 assert.equal(verified.snapshotSha256,sha(wire));
 overlap=verified.dailyChartComparison;
}else for(const code of ['601138','002274']){
 const chart=await readFrame(code,'none');assert.equal(chart.source,'tencent');assert.equal(chart.daily.adjustment,'none');
 const observed=chart.stock.bars.filter(b=>b.date<=snapshot.closedThrough);
 assert.ok(observed.length>400&&observed.every(b=>sameBar(b,raw.get(code).get(b.date)||{})));
 overlap.push({code,matchingBars:observed.length});
}
const diagnostic={...baseline,id:'alignment-stress-test',rules:{...baseline.rules,boxLookbackDays:5,maxBoxAmplitudePct:100,minDrawdownFrom2YHighPct:0,breakoutVolumeRatio:0.5,holdingTradingDays:1,stopLossPct:50,maxPositions:2,positionSizePct:30}};
const wanted={from:'2026-05-01',through:'2026-11-20'};
const a=replayDailyBacktest(snapshot,diagnostic,wanted),b=replayDailyBacktest(JSON.parse(wire),diagnostic,wanted);
assert.deepEqual(a,b);assert.ok(a.result.trades.length>0);
for(const t of a.result.trades){
 const s=raw.get(t.stockCode);
 assert.ok(s.has(t.buyDate)&&s.has(t.sellDate));
 assert.equal(t.buyPrice,s.get(t.buyDate).open);assert.equal(t.sellPrice,s.get(t.sellDate).open);
 assert.equal(cal.indexOf(t.buyDate)-cal.indexOf(t.buySignalDate),1);
 assert.ok(t.sellSignalDate<t.sellDate);
 assert.equal(t.holdingDays,cal.indexOf(t.sellDate)-cal.indexOf(t.buyDate));
}
const buys=Object.fromEntries(['601138','002274'].map(c=>[c,a.result.trades.filter(t=>t.stockCode===c).length]));
assert.ok(Object.values(buys).every(n=>n>0));
const suspendedTrade=a.result.trades.find(t=>t.stockCode==='002274'&&t.sellSignalDate<'2026-08-26'&&t.sellDate==='2026-09-02');
const held=a.result.trades.find(t=>t.stockCode==='002274'&&t.buyDate<'2026-08-26'&&t.sellDate>='2026-09-02');
const report={capturedAt:snapshot.capturedAt,snapshotSha256:sha(wire),baseline:{period:[official.result.startDate,official.result.endDate],sessions:official.result.equityCurve.length,trades:official.result.totalTrades,coverage:official.coverage,replayEqual:true},dailyChartComparison:overlap,diagnostic:{period:[a.result.startDate,a.result.endDate],closedTrades:buys,replayHashA:sha(JSON.stringify(a)),replayHashB:sha(JSON.stringify(b)),suspensionBridge:held??null,queuedExitAcrossSuspension:suspendedTrade??null,validatedAllFillDatesAndOpenPrices:true}};
if(process.argv.includes('--replay')){
 const verified=JSON.parse(await readFile(join(output,'report.json'),'utf8'));
 assert.deepEqual(report,verified);
}else{
 await writeFile(join(output,'report.json'),JSON.stringify(report,null,2));
 await writeFile(join(output,'diagnostic-result.json'),JSON.stringify(a,null,2));
}
console.log(JSON.stringify(report,null,2));
`},bundle:true,platform:'node',format:'esm',write:false});
await import('data:text/javascript;base64,'+Buffer.from(out.outputFiles[0].text).toString('base64'));

