import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {studySignature} from '../data/studySignature';
const {quote}=vi.hoisted(()=>({quote:vi.fn()}));vi.mock('../data/quoteFeed',()=>({readFrame:quote}));
const bars=Array.from({length:520},(_,i)=>({date:new Date(Date.UTC(2024,0,i+1)).toISOString().slice(0,10),open:10,close:10,high:i===1?20:11,low:10,volume:100,amount:1000,adjFactor:1}));
const frame={source:'tencent',date:bars.at(-1)!.date,stock:{name:'样本',bars}};
let lib:typeof import('./selectionStudies'),dir:string;
beforeAll(async()=>{dir=await mkdtemp(join(tmpdir(),'wd-chart-test-'));vi.stubEnv('WHALEDESK_STUDY_DIR',dir);lib=await import('./selectionStudies');});
afterAll(async()=>{vi.unstubAllEnvs();await rm(dir,{recursive:true,force:true});});
const body=(i:number)=>({code:'601138',adj:'qfq',start:bars[i-2].date,end:bars[i].date,signature:studySignature(bars.slice(i-2,i+1))});
describe('图上研究',()=>{
 it('使用末日，不读取未来；短历史单独标为未知',async()=>{quote.mockResolvedValue(frame);const s=await lib.newStudy(body(500));expect(s.checks.map(c=>c.pass)).toEqual([true,true,false,false]);const later={...frame,stock:{...frame.stock,bars:bars.map((b,i)=>i>500?{...b,high:10000}:b)}};quote.mockResolvedValue(later);expect((await lib.newStudy(body(500))).checks).toEqual(s.checks);expect((await lib.newStudy(body(15))).checks.map(c=>c.pass)).toEqual([null,null,null,false]);});
 it('不同证券、复权口径隔离；重复写入不覆盖原回答',async()=>{quote.mockResolvedValue(frame);const s=await lib.newStudy(body(507));const answer='本次研究的回撤条件没有满足，收盘没有突破。';await lib.saveStudyAnswer(s.id,answer);await lib.saveStudyAnswer(s.id,'重复写回不能更改已经保存的原回答。');expect((await lib.readStudy(s.id)).answer).toBe(answer);expect(await lib.listStudies('600011','qfq')).toEqual([]);expect(await lib.listStudies('601138','none')).toEqual([]);});
 it('错行情、演示行情与不完整选区不能提交',async()=>{quote.mockResolvedValue(frame);await expect(lib.newStudy({...body(510),signature:'other'})).rejects.toThrow('不同');await expect(lib.newStudy({...body(510),start:bars[510].date})).rejects.toThrow('两根');quote.mockResolvedValue({...frame,source:'demo'});await expect(lib.newStudy(body(510))).rejects.toThrow('真实');});
});
