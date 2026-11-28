import type {KlineBar} from '../types';
// A change detector for the actual OHLCV values the user saw, not a security token.
export function studySignature(bars:KlineBar[]){let h=2166136261;for(const b of bars){const row=[b.date,b.open,b.high,b.low,b.close,b.volume].join('|')+';';for(let i=0;i<row.length;i++)h=Math.imul(h^row.charCodeAt(i),16777619);}return (h>>>0).toString(16);}
