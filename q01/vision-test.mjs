// Run node q01/vision-test.mjs. Simulates Web Bluetooth, media and Gemini locally.
import {runInNewContext} from 'node:vm'
import assert from 'node:assert/strict'
import worker from './worker.mjs'
const get=async v=>(await worker.fetch(new Request('https://q01.test/?v='+v),{})).text()
assert.ok(!(await get(16)).includes('Test live view'))
const html=await get(17)
assert.ok(html.includes('Test live view'))
const script=html.split('<script>')[1].split('</script>')[0]
async function setup(mode){
 let now=1,id=0,n=0,stopped=false
 const timers=new Map(),event={},ops=[],data=[],els={}
 const timer=(fn,ms,repeat=0)=>{timers.set(++id,{fn,at:now+ms,repeat});return id}
 const step=async duration=>{
  const end=now+duration
  for(;;){
   await new Promise(resolve=>setImmediate(resolve))
   const next=[...timers.entries()].sort((a,b)=>a[1].at-b[1].at)[0]
   if(!next||next[1].at>end)break
   const [key,t]=next
   now=t.at
   if(t.repeat)t.at+=t.repeat
   else timers.delete(key)
   t.fn()
  }
  now=end
 }
 const el=k=>els[k]??=( {value:k==='#model'?'gemini':'1',textContent:'',disabled:false,removeAttribute(){},pause(){},play(){},get currentTime(){return now/1000},readyState:4,videoWidth:100,videoHeight:100} )
 const document={querySelector:el,addEventListener:(k,fn)=>event[k]=fn,createElement:()=>({
  getContext:()=>({drawImage(){}}),
  toDataURL:()=> 'data:image/jpeg;base64,'+Buffer.from(String(mode==='still'?0:n++)).toString('base64')
 })}
 const track={stop(){stopped=true},getSettings:()=>({displaySurface:mode==='window'?'window':'browser'})}
 const navigator={bluetooth:{},mediaDevices:{async getDisplayMedia(o){
  assert.equal(o.audio,false)
  return {getTracks:()=>[track],getVideoTracks:()=>[track],getAudioTracks:()=>[]}
 }}}
 const txMock={async writeValueWithoutResponse(raw){
  const a=Array.from(raw)
  ops.push([a[1],...a.slice(6)])
  if(a[1]!==253||mode==='empty')return
  const p=[1,1,0,0,0,255,216,1,255,217]
  test.receive(new DataView(new Uint8Array([188,253,p.length,0,0,0,...p]).buffer))
 }}
 const mic={enabled:true,stop(){}}
 const ws={close(){},readyState:1,bufferedAmount:0,send:x=>{if(!JSON.parse(x).realtimeInput.audioStreamEnd)data.push([now,JSON.parse(x)])}}
 const test=runInNewContext(script+`
 tx=txMock;stream={getAudioTracks:()=>[mic],getTracks:()=>[mic]};dc={readyState:'open'};socket=ws;controls(true)
 ;({receive,active:()=>!!view,end,limit:()=>sent=479})`,{
  txMock,ws,mic,window:{},document,navigator,Blob,TextDecoder,performance:{now:()=>now},
  setTimeout:timer,setInterval:(f,t)=>timer(f,t,t),clearInterval:k=>timers.delete(k),clearTimeout:k=>timers.delete(k),
  createImageBitmap:async()=>({width:100,height:100,close(){}})
 })
 const click=name=>{const b=el('#'+name);assert.ok(!b.disabled);b.onclick()}
 click(['tab','window'].includes(mode)?'tabVideo':'probe')
 return {step,click,el,ops,data,ws,test,hidden(){document.hidden=true;event.visibilitychange()},stopped:()=>stopped}
}
for(const mode of ['still','empty','motion','tab','window','cancel','hide','limit']){
 const {step,click,el,ops,data,ws,test,hidden,stopped}=await setup(mode)
 if(mode==='cancel'){await step(50);click('stopView')}
 if(['empty','still','window','cancel'].includes(mode)){
  await step(22000);assert.equal(test.active(),false);assert.equal(data.length,0)
  if(mode==='window')assert.ok(stopped())
 }else{
  await step(8000);assert.equal(data.length,0);assert.equal(el('#snap').disabled,true)
  click('broadcast')
  if(mode==='limit')test.limit()
  await step(5500)
  assert.ok(data.length>=(mode==='limit'?1:2))
  for(let i=0;i<data.length;i++){
   assert.equal(data[i][1].realtimeInput.video.mimeType,'image/jpeg')
   if(i)assert.ok(data[i][0]-data[i-1][0]>=1000)
  }
  const count=data.length
  ws.bufferedAmount=70000;await step(2500);assert.equal(data.length,count);ws.bufferedAmount=0
  if(mode==='hide')hidden()
  if(mode==='tab'){test.end('Ended');assert.ok(stopped())}
  if(mode==='motion')click('mute')
  if(mode==='limit')assert.equal(count,1)
  await step(2000);assert.equal(test.active(),false);assert.equal(data.length,count)
 }
 if(!['tab','window'].includes(mode)){
  assert.deepEqual(ops[0],[65,2,1,20,2])
  assert.deepEqual(ops.at(-1),[65,2,1,21,1])
  assert.ok(ops.every(op=>[253,69].includes(op[0])||[20,21].includes(op[3])))
 }else assert.equal(ops.length,0)
 console.log(mode,'passed',data.length,'frames')
}

// Exercise discovery and the five GATT steps without hardware or a voice session.
async function pairingTest(saved){
 const els={},requests=[],events=[]
 const el=k=>els[k]??={value:'gemini',removeAttribute(){}}
 const uuid=n=>'de5bf72'+n+'-d711-4e47-af26-65e3012a5dc7'
 const d={name:'Q01_fixture',gatt:{
  async connect(){
   events.push('connect')
   return {async getPrimaryService(id){
    events.push(id)
    return {async getCharacteristic(c){
     events.push(c)
     return {addEventListener(){},async startNotifications(){events.push('ready')}}
    }}
   }}
  }
 }}
 const bluetooth={async requestDevice(options){
  requests.push(options)
  if(options.filters)throw Object.assign(Error('no selection'),{name:'NotFoundError'})
  return d
 }}
 if(saved)bluetooth.getDevices=async()=>[{name:'other'},d]
 runInNewContext(script,{window:{},navigator:{bluetooth},document:{querySelector:el,addEventListener(){}},setInterval(){},clearInterval(){},setTimeout,clearTimeout})
 await new Promise(resolve=>setImmediate(resolve))
 assert.equal(requests.length,0)
 assert.equal(events.length,0)
 assert.equal(el('#resume').hidden,!saved)
 if(saved)await el('#resume').onclick()
 else{
  await el('#pair').onclick()
  assert.equal(requests[0].filters.at(-1).services[0],uuid(8))
  assert.match(el('#pairState').textContent,/Show all Bluetooth devices/)
  assert.equal(el('#scanAll').disabled,false)
  await el('#scanAll').onclick()
  assert.equal(requests[1].acceptAllDevices,true)
  assert.equal(requests[1].filters,undefined)
  assert.equal(requests[1].optionalServices[0],uuid(8))
 }
 assert.deepEqual(events,['connect',uuid(8),uuid('a'),uuid(9),'ready'])
 assert.equal(el('#probe').disabled,false)
 assert.match(el('#pairState').textContent,/Q01_fixture/)
 el('#forget').onclick()
 assert.equal(el('#resume').hidden,false)
 await el('#resume').onclick()
 assert.equal(events.length,10)
 assert.equal(requests.length,saved?0:2)
 console.log(saved?'Saved camera passed':'Cancelled picker, broad scan and reconnect passed')
}
await pairingTest(true)
await pairingTest(false)

// Simulate a hung discovery, a fresh GATT session and late callbacks.
for(const scenario of ['recover','timeout','missing','cancel','delayed','dropped']){
 const elements={},ops=[],pending=[],timers=new Map()
 const el=k=>elements[k]??={value:'gemini',removeAttribute(){}}
 const uuid=n=>'de5bf72'+n+'-d711-4e47-af26-65e3012a5dc7'
 const service={uuid:uuid(8),async getCharacteristic(k){
  ops.push(k);return {addEventListener(){},async startNotifications(){ops.push('ready')}}
 }}
 let i=0,now=0
 const later=(fn,ms)=>{timers.set(++i,{fn,at:now+ms});return i}
 const tick=async duration=>{
  const until=now+duration
  for(;;){
   await new Promise(resolve=>setImmediate(resolve))
   const t=[...timers].sort((a,b)=>a[1].at-b[1].at)[0]
   if(!t||t[1].at>until)break
   now=t[1].at;timers.delete(t[0]);t[1].fn()
  }
  now=until
 }
 const d={name:'Q01_fixture',gatt:{
  disconnect(){ops.push('disconnect');this.connected=false;d.ongattserverdisconnected?.()},
  async connect(){
   ops.push('connect');this.connected=true
   return {
    getPrimaryService(k){
     assert.equal(k,uuid(8));ops.push('direct')
     return new Promise(r=>{pending.push(r);if(scenario==='delayed')later(()=>r(service),14500)})
    },
    async getPrimaryServices(){
     ops.push('list')
     if(scenario==='timeout')return new Promise(r=>pending.push(r))
     if(scenario==='missing')return [{uuid:'unrelated'}]
     return [{uuid:'unrelated'},service]
    }
   }
  }
 }}
 runInNewContext(script,{window:{},navigator:{bluetooth:{async requestDevice(){ops.push('choose');return d}}},
  document:{querySelector:el,addEventListener(){}},setInterval(){},clearInterval(){},DOMException,setTimeout:later,clearTimeout:id=>timers.delete(id)})
 const result=el('#pair').onclick()
 await tick(18500)
 if(scenario==='cancel')el('#cancelPair').onclick()
 if(scenario==='dropped'){await tick(1500);d.gatt.disconnect()}
 await tick(58000)
 await result
 const before=ops.slice()
 for(const resolve of pending)resolve(service)
 await tick(5000)
 assert.deepEqual(ops,before)
 assert.equal(ops.filter(k=>k==='choose').length,1)
 assert.equal(ops.filter(k=>k==='connect').length,['cancel','delayed'].includes(scenario)?1:2)
 const ok=['recover','delayed'].includes(scenario)
 assert.equal(el('#probe').disabled,!ok)
 assert.equal(el('#cancelPair').hidden,true)
 if(!ok)assert.equal(el('#resume').hidden,false)
 if(scenario==='timeout')assert.match(el('#pairState').textContent,/did not finish/)
 if(scenario==='missing')assert.match(el('#pairState').textContent,/service missing/)
 if(scenario==='recover')assert.deepEqual(ops,['choose','connect','direct','disconnect','connect','list',uuid('a'),uuid(9),'ready'])
 if(scenario==='dropped')assert.match(el('#pairState').textContent,/dropped/)
 console.log('Discovery',scenario,'passed')
}
