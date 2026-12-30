import {runInNewContext} from 'node:vm'
import assert from 'node:assert/strict'
import worker from './worker.mjs'
const response=await worker.fetch(new Request('https://q01.test/live'),{})
assert.equal(response.status,200)
const html=await response.text(),script=html.split('<script>')[1].split('</script>')[0]
assert.ok(!/getDisplayMedia|Start photo feed|Test live view/.test(html))
const flush=()=>new Promise(r=>setImmediate(r))
async function setup({voice=true,camera=false,wrong=false,stale=false}={}){
 let time=500,id=0,ws,listener,serial=0
 const sent=[],ops=[],els={},timers=new Map(),events={},requested=[]
 const el=k=>{if(k.startsWith('#'))assert.ok(html.includes('id="'+k.slice(1)+'"'),k)
 return els[k]??={disabled:false,value:k==='#minutes'?'5':'',removeAttribute(){},pause(){},play(){},get currentTime(){return time/1000},readyState:4,videoWidth:640,videoHeight:480}}
 const later=(fn,ms,repeat=0)=>{timers.set(++id,{fn,at:time+ms,repeat});return id}
 async function tick(ms){
  const until=time+ms
  for(;;){
   await flush()
   const t=[...timers].sort((a,b)=>a[1].at-b[1].at)[0]
   if(!t||t[1].at>until)break
   now(t[1].at)
   if(t[1].repeat)t[1].at+=t[1].repeat
   else timers.delete(t[0])
   t[1].fn()
  }
  now(until)
 }
 function now(n){time=n}
 const mic={label:'Q01_ABCD',enabled:true,stop(){this.stopped=true}}
 const video={label:wrong?'Mac camera':'Q01_ABCD Video',getSettings:()=>({deviceId:'glass'}),stop(){this.stopped=true}}
 const devices={async enumerateDevices(){return [{kind:'audioinput',label:mic.label,deviceId:'ear'},{kind:'videoinput',label:'Mac webcam',deviceId:'local'},...(camera?[{kind:'videoinput',label:'Q01_ABCD Video',deviceId:'glass'}]:[])]},
 async getUserMedia(opts){
  requested.push(opts)
  if(opts.video){
   assert.equal(opts.video.deviceId.exact,'glass')
   return {getTracks:()=>[video],getVideoTracks:()=>[video]}
  }
  return {getTracks:()=>[mic],getAudioTracks:()=>[mic]}
 }}
 function emit(cmd,p){
  listener({target:{value:new DataView(Uint8Array.from([188,cmd,p.length,0,0,0,...p]).buffer)}})
 }
 const ch={addEventListener(k,fn){listener=fn},async startNotifications(){},async writeValueWithoutResponse(raw){
  const a=Array.from(raw);ops.push([a[1],...a.slice(6)])
  if(a[1]===65&&a[8]===1&&!stale)emit(115,[2])
  if(a[1]===253)emit(253,[1,1,0,0,0,255,216,++serial,255,217])
 }}
 const device={name:'Q01_ABCD',gatt:{async connect(){this.connected=true;return {async getPrimaryService(){return {async getCharacteristic(){return ch}}}}},disconnect(){this.connected=false}}}
 class Socket{constructor(){ws=this;this.readyState=1;this.bufferedAmount=0}send(s){sent.push(JSON.parse(s))}close(){this.closed=true}}
 class AudioContext{async resume(){}createScriptProcessor(){return {connect(){},disconnect(){}}}createMediaStreamSource(){return {connect(){}}}close(){}}
 const document={querySelector:el,addEventListener:(k,fn)=>events[k]=fn,createElement:()=>({getContext:()=>({drawImage(){}}),toDataURL:()=> 'data:image/jpeg;base64,abc'})}
 runInNewContext(script,{document,window:{},navigator:{bluetooth:{async requestDevice(){return device}},mediaDevices:devices},console,WebSocket:Socket,AudioContext,AbortController,Blob,TextDecoder,DOMException,performance:{now:()=>time},setTimeout:later,setInterval:(f,t)=>later(f,t,t),clearInterval:k=>timers.delete(k),clearTimeout:k=>timers.delete(k),createImageBitmap:async()=>({width:8,height:8,close(){}}),fetch:async()=>Response.json({model:'fixture',version:'v1alpha',token:'not-a-key'})})
 const click=k=>{const b=el('#'+k);assert.ok(!b.disabled,k);return b.onclick()}
 await click('pair');await flush()
 assert.equal(ops.length,0);assert.equal(requested.length,0)
 el('#pass').value='fixture';el('#voicePhoto').checked=voice
 await click('start')
 ws.onopen()
 const push=obj=>ws.onmessage({data:JSON.stringify(obj)})
 assert.equal(!!sent[0].setup.inputAudioTranscription,voice)
 push({setupComplete:{}})
 const speech=text=>push({serverContent:{inputTranscription:{text}}})
 const count=()=>sent.filter(e=>e.realtimeInput?.video).length
 const hide=()=>{document.hidden=true;events.visibilitychange()}
 return {el,tick,ops,click,speech,count,hide,device,requested,mic,video,ws}
}
for(const option of ['voice','manual','stale','wrong','video','cancel','hide','disconnect']){
 const camera=['wrong','video'].includes(option)
 const t=await setup({camera,voice:option!=='manual',stale:option==='stale',wrong:option==='wrong'})
 const {speech,count,click,el,ops,tick}=t
 assert.equal(el('#preview').hidden,!camera)
 assert.equal(t.requested.length,1)
 speech('What colour is this?');await tick(3500);assert.equal(ops.length,0)
 if(camera){
  await click('preview');await tick(600);assert.equal(count(),0)
  if(option==='wrong'){assert.ok(t.video.stopped);assert.equal(el('#share').hidden,true)}
  else{
   click('share');await tick(3100);assert.ok(count()>=2&&count()<=3)
   const n=count();t.ws.bufferedAmount=100000;await tick(2000);assert.equal(count(),n)
   t.ws.bufferedAmount=0;click('mute');await tick(5000);assert.equal(count(),n);assert.ok(t.video.stopped)
  }
  assert.equal(ops.length,0)
 }else{
  speech('Glas');speech('ses, look');speech(' now.')
  await tick(450)
  if(option==='cancel')click('mute')
  if(option==='hide')t.hide()
  if(option==='disconnect'){t.device.gatt.disconnect();t.device.ongattserverdisconnected()}
  await tick(4100)
  if(option==='manual'){assert.equal(ops.length,0);click('snap');await tick(2200)}
  assert.equal(count(),['voice','manual'].includes(option)?1:0)
  assert.ok(ops.filter(o=>o[0]===65&&o[3]===1).length<=1)
  await tick(12000);assert.equal(count(),['voice','manual'].includes(option)?1:0)
 }
 if(option!=='disconnect')click('end')
 assert.ok(t.ws.closed&&t.mic.stopped&&!t.device.gatt.connected)
 console.log(option,'passed')
}
