'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {Client}=require('../devices/chakshu/transfer.js');
test('C3 SD sync requests lossless opcode31 and preserves every byte including final partial packet',async()=>{
 const input=Uint8Array.from({length:9002},(_,i)=>(i*73+i%11)&255);
 const c=new Client({module:{id:2,mediaVersion:4},mediaFeatures:0x41});
 const stream=new EventTarget();c.subscribeStream=async()=>{c.stream=stream;};
 c._request=async op=>{assert.equal(op,3);return {total:input.length,sessionToken:99};};
 const operations=[];
 c.sendOnly=async(op,offset,signal,id,path,credits,pace,token)=>{
  operations.push(op);assert.equal(op,31);assert.equal(token,99);assert.equal(path,'');
  assert(credits<=10&&pace>=10);
  for(let n=0;n<credits&&offset<input.length;n++){
   const bytes=input.slice(offset,offset+480),p=new Uint8Array(16+bytes.length),v=new DataView(p.buffer);
   p[0]=0xcc;p[1]=1;p[2]=1;v.setUint32(4,id,true);v.setUint32(8,input.length,true);v.setUint32(12,offset,true);p.set(bytes,16);
   const event=new Event('characteristicvaluechanged');Object.defineProperty(event,'target',{value:{value:v}});stream.dispatchEvent(event);offset+=bytes.length;
  }
  const p=new Uint8Array(16),v=new DataView(p.buffer);p[0]=0xcc;p[1]=1;p[2]=2;v.setUint32(4,id,true);v.setUint32(8,input.length,true);v.setUint32(12,offset,true);
  const event=new Event('characteristicvaluechanged');Object.defineProperty(event,'target',{value:{value:v}});stream.dispatchEvent(event);
 };
 const blob=await c.file('/synap/test.WAV');
 assert.deepEqual(new Uint8Array(await blob.arrayBuffer()),input);assert.equal(blob.synapTransferEncoding,'original');assert(operations.length>1);
});
test('only SD v4 opts into faster PCM and repeated loss restores conservative transfer',()=>{
 for(const [id,mediaVersion,reliable] of [[2,4,false],[2,3,true],[2,1,true],[3,4,false]]){
  const c=new Client({module:{id,mediaVersion},mediaFeatures:0x41});assert.equal(c.reliableC3SdMode,reliable);assert.equal(c.compressedSupported,false);
 }
 const c=new Client({module:{id:2,mediaVersion:4},mediaFeatures:0x41});
 for(let i=0;i<40;i++)c.adaptWindow(true,false,c.fastCredits,150,true,true);
 assert.equal(c.fastPaceMs,10);assert.equal(c.fastCredits,10);
 for(let i=0;i<3;i++)c.adaptWindow(false,true,c.fastCredits,150,true,true);
 assert.equal(c.fastPaceMs,15);assert.equal(c.fastCredits,6);assert.equal(c.fastDisabled,true);
});
test('SD-only PCM ramp reaches 10ms within eleven clean windows and retains loss hold',()=>{
 const c=new Client({module:{id:2,mediaVersion:4},mediaFeatures:0x41});
 for(let i=0;i<11;i++)c.adaptWindow(true,false,c.fastCredits,150,true,true);
 assert.equal(c.fastPaceMs,10);assert.equal(c.fastCredits,10);
 c.adaptWindow(false,true,10,150,true,true);
 for(let i=0;i<23;i++)c.adaptWindow(true,false,c.fastCredits,150,true,true);
 assert.equal(c.fastPaceMs,15);
});
for (const drop of [false,true]) test(`bounded PCM read ahead preserves bytes with tail loss=${drop}`,async()=>{
 const input=Uint8Array.from({length:24017},(_,i)=>(i*31)&255);
 const c=new Client({module:{id:2,mediaVersion:4},mediaFeatures:0x41});
 c.fastCredits=10;c.fastPaceMs=10;
 const stream=new EventTarget();c.subscribeStream=async()=>{c.stream=stream;};
 let repairs=0;
 c._request=async(op,offset)=>{if(op===4){repairs++;return {total:input.length,offset,bytes:input.slice(offset,offset+Math.min(480,4096-offset%4096))};}return {total:input.length,sessionToken:99};};
 let worker=Promise.resolve(),active=0,maxActive=0,early=false,dropped=false;
 function emit(id,offset,bytes,kind){const p=new Uint8Array(16+bytes.length),v=new DataView(p.buffer);
  p[0]=0xcc;p[1]=1;p[2]=kind;v.setUint32(4,id,true);v.setUint32(8,input.length,true);v.setUint32(12,offset,true);p.set(bytes,16);
  const e=new Event('characteristicvaluechanged');Object.defineProperty(e,'target',{value:{value:v}});stream.dispatchEvent(e);
 }
 c.sendOnly=async(op,offset,signal,id,path,credits)=>{
  assert.equal(op,31);if(active)early=true;active++;maxActive=Math.max(maxActive,active);
  worker=worker.then(async()=>{
   for(let n=0;n<credits&&offset<input.length;n++){
    await new Promise(setImmediate);
    const bytes=input.slice(offset,offset+Math.min(480,4096-offset%4096));
    if(drop&&!dropped&&offset===3840){dropped=true;}else emit(id,offset,bytes,1);
    offset+=bytes.length;
   }
   active--;emit(id,offset,new Uint8Array(),2);
  });
 };
 const blob=await c.file('/synap/test.WAV');await worker;
 assert.deepEqual(new Uint8Array(await blob.arrayBuffer()),input);
 assert(maxActive<=2);assert.equal(repairs,drop?1:0);assert.equal(c.fastPaceMs,10);
 assert.equal(active,0);if(drop)assert(dropped);
});
test('11-credit v4 window selectively repairs one missing packet at 9ms without throttling',async()=>{
 const input=Uint8Array.from({length:11023},(_,i)=>(i*19+i%7)&255);
 const c=new Client({module:{id:2,mediaVersion:4},mediaFeatures:0x41});
 c.fastCredits=11;c.compactCreditCeiling=11;c.fastPaceMs=9;
 const stream=new EventTarget();c.subscribeStream=async()=>{c.stream=stream;};
 let repairs=0,dropped=false,windows=0;
 c._request=async(op,offset)=>{
  if(op===4){repairs++;return {total:input.length,offset,bytes:input.slice(offset,offset+480)};}
  assert.equal(op,3);return {total:input.length,sessionToken:171};
 };
 function emit(id,offset,bytes,kind){
  const p=new Uint8Array(16+bytes.length),v=new DataView(p.buffer);
  p[0]=0xcc;p[1]=1;p[2]=kind;v.setUint32(4,id,true);
  v.setUint32(8,input.length,true);v.setUint32(12,offset,true);p.set(bytes,16);
  const event=new Event('characteristicvaluechanged');
  Object.defineProperty(event,'target',{value:{value:v}});stream.dispatchEvent(event);
 }
 c.sendOnly=async(op,offset,signal,id,path,credits,pace,token)=>{
  assert.equal(op,31);assert.equal(credits,11);assert.equal(pace,9);assert.equal(token,171);
  windows++;
  for(let i=0;i<credits&&offset<input.length;i++){
   const bytes=input.slice(offset,offset+480);
   if(!dropped&&i===4){dropped=true;}else emit(id,offset,bytes,1);
   offset+=bytes.length;
  }
  emit(id,offset,new Uint8Array(),2);
 };
 const result=await c.file('/synap/test.WAV');
 assert.deepEqual(new Uint8Array(await result.arrayBuffer()),input);
 assert.equal(result.synapTransferEncoding,'original');
 assert.equal(repairs,1);assert.equal(dropped,true);assert(windows>1);
 assert.equal(c.fastPaceMs,9);assert.equal(c.compactCreditCeiling,11);
});
test('v4 PCM increases to 11 credits only after 9ms clean headroom; recovered loss does not throttle',()=>{
 const c=new Client({module:{id:2,mediaVersion:4},mediaFeatures:0x41});
 c.fastCredits=10;c.fastPaceMs=10;
 for(let i=0;i<63;i++)c.adaptWindow(true,false,10,110,true,true);
 assert.equal(c.fastPaceMs,10);assert.equal(c.compactCreditCeiling,10);
 c.adaptWindow(true,false,10,110,true,true);
 assert.equal(c.fastPaceMs,9);
 for(let i=0;i<30;i++)c.adaptWindow(true,false,10,110,true,true);
 assert.equal(c.compactCreditCeiling,10);
 c.adaptWindow(true,false,10,110,true,true);
 assert.equal(c.compactCreditCeiling,11);
 // Credit grant increases only at the existing two-window slow-start cadence.
 for(let i=0;i<2;i++)c.adaptWindow(true,false,10,110,true,true);
 assert.equal(c.fastCredits,11);
 c.adaptWindow(true,false,11,110,true,true);
 assert.equal(c.fastPaceMs,9);assert.equal(c.compactCreditCeiling,11);
 c.adaptWindow(false,true,11,1600,true,true);
 assert.equal(c.compactCreditCeiling,10);assert.equal(c.fastPaceMs,15);
 assert.equal(c.fastCredits,6);
 const older=new Client({module:{id:2,mediaVersion:3},mediaFeatures:0x41});
 older.fastCredits=10;older.fastPaceMs=10;
 for(let i=0;i<200;i++)older.adaptWindow(true,false,10,110,true,true);
 assert.equal(older.compactCreditCeiling,10);
});
test('C3 SD 9ms headroom requires 64 clean windows and loss blocks further probing',()=>{
 const c=new Client({module:{id:2,mediaVersion:4},mediaFeatures:0x41});
 c.fastCredits=10;c.fastPaceMs=10;
 for(let i=0;i<63;i++)c.adaptWindow(true,false,10,110,true,true);
 assert.equal(c.fastPaceMs,10);
 c.adaptWindow(true,false,10,110,true,true);assert.equal(c.fastPaceMs,9);
 c.adaptWindow(false,true,10,110,true,true);assert.equal(c.fastPaceMs,15);
 for(let i=0;i<150;i++)c.adaptWindow(true,false,c.fastCredits,110,true,true);
 assert.equal(c.fastPaceMs,10);assert.equal(c.pcmHeadroomBlocked,true);
 const old=new Client({module:{id:2,mediaVersion:3},mediaFeatures:0x41});
 old.fastCredits=10;old.fastPaceMs=10;
 for(let i=0;i<100;i++)old.adaptWindow(true,false,10,110,true,true);
 assert.equal(old.fastPaceMs,10);
});

for (const scenario of [
 {name:'two adjacent losses across cache boundary',length:11023,drops:[3840,4320]},
 {name:'one lost packet in final partial window',length:1043,drops:[480]},
 {name:'final short packet lost',length:1043,drops:[960]},
 {name:'two losses in final partial window',length:1043,drops:[0,480]},
 {name:'lost END plus interior packet',length:4800,drops:[3840],noEnd:true},
 {name:'lost END plus final packet',length:4800,drops:[4320],noEnd:true},
 {name:'lost END plus final partial packet',length:1043,drops:[960],noEnd:true},
 {name:'three lost packets with explicit END',length:11023,drops:[960,1920,4320]},
 {name:'four lost packets with explicit END',length:11023,drops:[0,480,1920,4320]},
]) test(`packed PCM repairs ${scenario.name} at the same pace`,async()=>{
 const input=Uint8Array.from({length:scenario.length},(_,i)=>(i*23+i%11)&255);
 const c=new Client({module:{id:2,mediaVersion:4},mediaFeatures:0x41});
 c.fastCredits=10;c.fastPaceMs=10;
 const stream=new EventTarget();c.subscribeStream=async()=>{c.stream=stream;};
 const repairs=[],windows=[];const dropped=new Set();
 const emit=(id,offset,bytes,kind)=>{
  const packet=new Uint8Array(16+bytes.length),view=new DataView(packet.buffer);
  packet[0]=0xcc;packet[1]=1;packet[2]=kind;view.setUint32(4,id,true);
  view.setUint32(8,input.length,true);view.setUint32(12,offset,true);packet.set(bytes,16);
  const event=new Event('characteristicvaluechanged');
  Object.defineProperty(event,'target',{value:{value:view}});stream.dispatchEvent(event);
 };
 c._request=async(op,offset,path)=>{
  if(op===3)return {total:input.length,sessionToken:99};
  assert.equal(op,4);assert.equal(path,'/synap/test.WAV');repairs.push(offset);
  return {total:input.length,offset,bytes:input.slice(offset,offset+480)};
 };
 c.sendOnly=async(op,offset,signal,id,path,credits,pace)=>{
  assert.equal(op,31);assert.equal(pace,10);windows.push(offset);
  for(let n=0;n<credits&&offset<input.length;n++){
   const bytes=input.slice(offset,offset+480);
   if(scenario.drops.includes(offset)&&!dropped.has(offset))dropped.add(offset);
   else emit(id,offset,bytes,1);
   offset+=bytes.length;
  }
  if(!scenario.noEnd)emit(id,offset,new Uint8Array(),2);
 };
 const blob=await c.file('/synap/test.WAV');
 assert.deepEqual(new Uint8Array(await blob.arrayBuffer()),input);
 assert.deepEqual(repairs,scenario.drops);assert.equal(c.fastPaceMs,10);
 assert.equal(c.fastWindowFailures,0);assert.equal(c.fastLossHoldWindows,0);
 assert.equal(blob.synapTransferEncoding,'original');
 assert.equal(windows.length,Math.ceil(input.length/4800));
});
