/** Aligned, causal series; null means unknown (never zero-filled). Inputs share one trading-bar timeline. */
type Values = readonly (number|null)[];
type Conditions = readonly (boolean|null)[];
function period(n:number,min=1){if(!Number.isSafeInteger(n)||n<min)throw Error('无效公式周期');}
const finite=(x:number|null):x is number=>x!==null&&Number.isFinite(x);
export function REF<T>(xs:readonly T[],n:number):(T|null)[]{period(n,0);return xs.map((_,i)=>i<n?null:xs[i-n]);}
function rolling(xs:Values,n:number,fn:(x:number[])=>number){
 period(n);return xs.map((_,i)=>{if(i<n-1)return null;const w=xs.slice(i-n+1,i+1);return w.every(finite)?fn(w):null;});
}
export const MA=(x:Values,n:number)=>rolling(x,n,w=>w.reduce((a,b)=>a+b,0)/n);
export const HHV=(x:Values,n:number)=>rolling(x,n,w=>Math.max(...w));
export const LLV=(x:Values,n:number)=>rolling(x,n,w=>Math.min(...w));
// First finite observation seeds the EMA; an explicit null breaks the chain.
export function EMA(xs:Values,n:number){period(n);let prev:number|null=null;return xs.map((v):number|null=>{
 if(!finite(v)){prev=null;return null;}prev=prev===null?v:(prev*(n-1)+2*v)/(n+1);return prev;
});}
export function CROSS(a:Values,b:Values){if(a.length!==b.length)throw Error('公式序列未对齐');return a.map((x,i)=>{
 const p=a[i-1],q=b[i-1],y=b[i];return i>0&&finite(x)&&finite(y)&&finite(p)&&finite(q)?p<=q&&x>y:null;
});}
export function COUNT(xs:Conditions,n:number){return rolling(xs.map(v=>v===null?null:Number(v)),n,w=>w.reduce((a,b)=>a+b,0));}
type Bar={date:string;high:number;low:number;close:number;volume:number;isSuspended?:boolean};
export const FORMULA_VERSION='daily-breakout-v1';
// Form the window by actual sessions for THIS security; do not borrow the benchmark's row index.
export function dailyLevels(bars:readonly Bar[],i:number,n=50){
 period(n);const b=bars[i],prior:Bar[]=[];
 if(!b||b.isSuspended||!(b.volume>0))return null;
 for(let k=i-1;k>=0&&prior.length<Math.max(5,n);k--){const p=bars[k];if(!p.isSuspended&&p.volume!==0)prior.push(p);}
 prior.reverse();
 const end=prior.at(-1)?.date??null,start=prior.at(-n)?.date??null;
 const upper=HHV(prior.map(p=>p.high),n).at(-1)??null,lower=LLV(prior.map(p=>p.low),n).at(-1)??null;
 const avg=MA(prior.slice(-5).map(p=>p.volume),5).at(-1)??null;
 return {version:FORMULA_VERSION,date:b.date,lookback:n,start,end,upper,lower,avgVolume5:avg,volumeRatio:avg!==null&&avg>0?b.volume/avg:null};
}
export const formatLevel=(v:number|null|undefined,digits:number)=>v==null?'—':v.toFixed(digits);

