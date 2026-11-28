import { readFrame } from '../data/quoteFeed';
import {studySignature} from '../data/studySignature';
import {dailyLevels,formatLevel} from '../engine/dailyFormula';
import { detectConsolidationBox } from '../engine/strategyEngine';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type {ChartStudy,ChartStudySummary} from '../data/chartStudies';

const root = process.env.WHALEDESK_STUDY_DIR || join(homedir(),'.whaledesk','chart-studies-v1');
const validId=(id:string)=>/^[0-9a-f-]{36}$/i.test(id);
async function get(id:string):Promise<ChartStudy>{if(!validId(id))throw Error('研究编号无效');return JSON.parse(await readFile(join(root,id+'.json'),'utf8'));}
export async function readStudy(id:string){const record=await get(id);try {record.answer=JSON.parse(await readFile(join(root,id+'.answer'),'utf8'));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;}return record;}
async function loadStudies(code?:string,adj?:string){
 let names:string[];try{names=await readdir(root);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return [];throw e;}
 const rows=await Promise.all(names.filter(n=>n.endsWith('.json')&&validId(n.slice(0,-5))).map(async n=>{
   const record=await get(n.slice(0,-5));
   if(code&&(record.code!==code||record.adj!==adj))return undefined;
   return record;
 }));
 return rows.filter((r):r is ChartStudy=>!!r).sort((a,b)=>b.created.localeCompare(a.created)||b.id.localeCompare(a.id));
}
export async function listStudies(code:string,adj:string){
 return Promise.all((await loadStudies(code,adj)).map(r=>readStudy(r.id)));
}
export async function recentStudies():Promise<ChartStudySummary[]>{
 return Promise.all((await loadStudies()).slice(0,30).map(async ({id,code,name,adj,start,end,created,strategy})=>{
   const answered=!!(await readStudy(id)).answer;
   return {id,code,name,adj,start,end,created,strategy,answered};
 }));
}
export async function newStudy(body:any){
 const {code,start,end,adj}=body; if(!/^\d{6}$/.test(code)||!['qfq','none'].includes(adj)||![start,end].every(v=>/^\d{4}-\d\d-\d\d$/.test(v))||start>=end)throw Error('请框选至少两根日 K');
 const frame=await readFrame(code,adj);if(frame.source!=='tencent')throw Error('真实日 K 暂不可用，未提交研究');
 const bars=frame.stock.bars, first=bars.findIndex(b=>b.date===start), i=bars.findIndex(b=>b.date===end);
 if(first<0||i<=first)throw Error('区间与当前行情不一致');
 const history=bars.slice(0,i+1),box=detectConsolidationBox(history,50),last=bars[i], span=bars.slice(first,i+1),peak=Math.max(...history.slice(-501).map(b=>b.high)),dd=+(100*(peak-last.close)/peak).toFixed(1);
 if(studySignature(span)!==body.signature)throw Error('当前图与服务端行情不同，请等待行情刷新后重新框选');
 const formula=dailyLevels(bars,i,50);
 if(body.formula!==undefined&&JSON.stringify(body.formula)!==JSON.stringify(formula))throw Error('指标窗口行情已变化，请刷新后重新框选');
 const checks=[
 {key:'low',name:'低位回撤',rule:'相对前500根及当日最高价回撤 ≥30%',value:i>=500?dd+'%':null,pass:i>=500?dd>=30:null},
 {key:'box',name:'窄幅横盘',rule:'此前50根箱体振幅 ≤15%',value:box?box.amplitudePct+'%':null,pass:box?box.amplitudePct<=15:null},
 {key:'price',name:'收盘突破',rule:'末日收盘高于此前50根的最高价',value:formula?.upper!=null?last.close+' / '+formatLevel(formula.upper,2):null,pass:formula?.upper!=null?last.close>formula.upper:null},
 {key:'vol',name:'放量',rule:'末日成交量 / 前5日均量 ≥1.5',value:formula?.volumeRatio!=null?formatLevel(formula.volumeRatio,4):null,pass:formula?.volumeRatio!=null?formula.volumeRatio>=1.5:null}
 ];
 const record={id:randomUUID(),code,name:frame.stock.name,adj,start,end,count:span.length,low:Math.min(...span.map(b=>b.low)),high:Math.max(...span.map(b=>b.high)),created:new Date().toISOString(),strategy:'低位横盘突破（标准条件 v1）',source:frame.source,dataDate:frame.date,formula,checks};
 await mkdir(root,{recursive:true});await writeFile(join(root,record.id+'.json'),JSON.stringify(record),{flag:'wx'});return record;
}
export async function saveStudyAnswer(id:string,answer:string){await get(id); if(typeof answer!=='string'||answer.trim().length<12||answer.length>5000)throw Error('缺少完整解释');
 try{await writeFile(join(root,id+'.answer'),JSON.stringify(answer.trim()),{flag:'wx'});}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e;}return {saved:true,id};}
