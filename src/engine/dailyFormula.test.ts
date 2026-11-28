import {expect,it} from 'vitest';
import {MA,EMA,HHV,LLV,REF,CROSS,COUNT,dailyLevels} from './dailyFormula';
it('七种基础公式保留输入索引、预热空值以及交叉的等号边界',()=>{
 const x=[1,1,4,2];expect(MA(x,2)).toEqual([null,1,2.5,3]);expect(EMA(x,3)).toEqual([1,1,2.5,2.25]);
 expect(REF(HHV(x,2),1)).toEqual([null,null,1,4]);expect(LLV(x,2)).toEqual([null,1,1,2]);
 const cross=CROSS(x,[1,1,2,2]);expect(cross).toEqual([null,false,true,false]);expect(COUNT(cross,2)).toEqual([null,null,1,1]);
 expect(MA([2,null,3,5],2)).toEqual([null,null,null,4]);expect(()=>REF(x,-1)).toThrow();expect(()=>CROSS(x,[1])).toThrow();
});
it('窗口不含信号日、缺日不造行、停牌不占根数；量比按未舍入值判断',()=>{
 const make=(i:number)=>({date:String(i),high:i,low:1,close:3,volume:1000,isSuspended:false});
 const bars=[1,2,3,4,5,9,10,11].map(make);bars[5]={...bars[5],isSuspended:true,high:900,volume:0};bars[6].volume=1499;bars[6].high=700;
 expect(dailyLevels(bars,6,5)).toMatchObject({upper:5,lower:1,volumeRatio:1.499,start:'1',end:'5',date:'10'});
 expect(dailyLevels(bars,5,5)).toBeNull();expect(dailyLevels(bars,3,5)?.upper).toBeNull();
 expect(dailyLevels(bars,6,5)).toEqual(dailyLevels(bars.slice(0,7),6,5));
});
