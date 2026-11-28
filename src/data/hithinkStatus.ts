import {hithinkQuery, resolveHithinkApiKey} from './hithink';

export type HithinkStatus={state:'missing'|'configured'|'connected'|'failed';checkedAt?:string;message?:string};
let last:HithinkStatus|undefined, pending:Promise<HithinkStatus>|undefined;
export function hithinkStatus():HithinkStatus{
  if(!resolveHithinkApiKey()){last=undefined;return {state:'missing'};}
  return last??{state:'configured'};
}
export function checkHithink():Promise<HithinkStatus>{
  if(hithinkStatus().state==='missing')return Promise.resolve({state:'missing'});
  if(!pending)pending=(async():Promise<HithinkStatus>=>{
    try{
      const quote=await hithinkQuery({kind:'snapshot',code:'601138'});
      if(!('price' in quote)||typeof quote.price!=='number'||quote.price<=0)throw Error('未取得有效行情');
      last={state:'connected',checkedAt:new Date().toISOString()};
    }catch(e){last={state:'failed',checkedAt:new Date().toISOString(),message:e instanceof Error?e.message:'行情检测失败'};}
    return last;
  })().finally(()=>{pending=undefined;});
  return pending;
}
