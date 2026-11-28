import { STOCK_MAP } from './aSharesData';
import { marketCode } from './quoteFeed';
let rows:{code:string;name:string;py:string}[]=[];
let fetched=0;
let inFlight:Promise<void>|undefined;
export async function resolveCode(query:string):Promise<string|undefined>{
  const q=query.trim().toUpperCase(); if(marketCode(q)) return q;
  if(!q||q.length>40) return;
  const known=Object.values(STOCK_MAP).find(s=>s.name===q||s.pinyin===q||s.aliases?.includes(q));
  if(known) return known.code;
  if(Date.now()-fetched>86400000){
    inFlight??=(async()=>{const r=await fetch('https://www.cninfo.com.cn/new/data/szse_stock.json',{signal:AbortSignal.timeout(4800)});
      if(!r.ok)throw Error();const data=await r.json();
      rows=data.stockList.filter((i:any)=>i.category==='A股'&&marketCode(i.code)).map((i:any)=>({code:i.code,name:i.zwjc,py:String(i.pinyin).toUpperCase()}));fetched=Date.now();
    })().finally(()=>{inFlight=undefined;});try{await inFlight;}catch{/* preserve catalog */}
  }
  const exact=rows.filter(r=>r.name.toUpperCase()===q||r.py===q);
  return exact.length===1?exact[0].code:undefined;
}
