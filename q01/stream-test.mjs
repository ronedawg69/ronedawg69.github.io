import {runInNewContext} from 'node:vm'
import assert from 'node:assert/strict'
import worker from './worker.mjs'
const origin='https://q01.test'
async function load(path){
 const r=await worker.fetch(new Request(origin+path),{})
 assert.equal(r.status,200)
 assert.equal(r.headers.get('Permissions-Policy'),'camera=(), microphone=(), display-capture=()')
 const html=await r.text()
 assert.ok(!html.includes('getUserMedia')&&!html.includes('getDisplayMedia')&&!html.includes('WebSocket(')&&!html.includes('fetch('))
 return html.split('<script>')[1].split('</script>')[0]
}
const player=await load('/phone'),script=await load('/stream')
const phoneTest=(hash,expected)=>{
 const els={}
 const $=k=>els[k]??={}
 runInNewContext(player,{document:{querySelector:$},location:{hash}})
 assert.equal($('#url').textContent,'rtsp://'+expected+':8554/ch0')
 assert.equal(decodeURIComponent($('#open').href.split('url=')[1]),$('#url').textContent)
}
phoneTest('#192.168.31.1','192.168.31.1')
phoneTest('#192.168.47.2','192.168.47.2')
phoneTest('#example.org','192.168.31.1')
const flush=()=>new Promise(r=>setImmediate(r))
for(const scenario of ['normal','lost','power','timeout','late','exit']){
 const elements={},ops=[],timers=new Map(),events={},window={}
 let now=0,id=0,notify
 const el=k=>elements[k]??={hidden:false,textContent:'',getContext(){return {clearRect(){},fillRect(){}}}}
 const later=(fn,ms,repeat=0)=>{timers.set(++id,{fn,at:now+ms,repeat});return id}
 async function tick(ms){
  const end=now+ms
  for(;;){
   await flush()
   const t=[...timers].sort((a,b)=>a[1].at-b[1].at)[0]
   if(!t||t[1].at>end)break
   now=t[1].at
   if(t[1].repeat)t[1].at+=t[1].repeat
   else timers.delete(t[0])
   t[1].fn()
  }
  now=end
 }
 const ch={async writeValueWithoutResponse(bytes){ops.push([bytes[1],...bytes.slice(6)])},addEventListener(key,fn){notify=fn},async startNotifications(){}}
 const dev={name:'Q01_fixture',gatt:{async connect(){this.connected=true;return {async getPrimaryService(){return {async getCharacteristic(){return ch}}}}},disconnect(){this.connected=false;dev.ongattserverdisconnected?.()}}}
 const doc={querySelector:el,addEventListener:(k,fn)=>events[k]=fn}
 const emit=bytes=>notify({target:{value:new DataView(Uint8Array.from(bytes).buffer)}})
 const ctx={document:doc,navigator:{bluetooth:{async requestDevice(){return dev}}},TextDecoder,TextEncoder,window,location:{origin},Date:{now:()=>now},setTimeout:later,clearTimeout:k=>timers.delete(k),setInterval:(fn,ms)=>later(fn,ms,ms),clearInterval:k=>timers.delete(k)}
 const api=runInNewContext(script+';({packet,matrix})',ctx)
 assert.ok(el('#start').disabled)
 await el('#pair').onclick()
 assert.equal(ops.length,0);assert.equal(el('#start').disabled,false)
 await el('#start').onclick()
 assert.deepEqual(ops[0],[65,2,1,20,2])
 const ssid='Q01_test',key='test;12345'
 const data=api.packet(65,[2,1,20,1,ssid.length,0,key.length,0,...Buffer.from(ssid+key)])
 emit(data.slice(0,12));emit(data.slice(12))
 assert.equal(el('#password').textContent,key)
 assert.equal(el('#wifi').hidden,false)
 emit(api.packet(115,[8,192,168,31,1]))
 assert.equal(el('#address').textContent,'rtsp://192.168.31.1:8554/ch0')
 await tick(5100)
 assert.deepEqual(ops[1],[69,4,1])
 doc.hidden=true;events.visibilitychange()
 assert.equal(el('#password').textContent,'')
 doc.hidden=false;el('#hide').onclick()
 assert.equal(el('#password').textContent,key)
 if(scenario==='normal')await el('#stop').onclick()
 if(scenario==='lost')dev.gatt.disconnect()
 if(scenario==='power')emit(api.packet(65,[2,1,138]))
 if(scenario==='timeout')await tick(600000)
 if(scenario==='late'){await el('#stop').onclick();emit(data)}
 if(scenario==='exit')window.onpagehide()
 await tick(10000)
 assert.equal(el('#password').textContent,'')
 assert.equal(el('#session').hidden,true)
 if(scenario!=='lost')assert.deepEqual(ops.at(-1),[65,2,1,21,1])
 else assert.match(el('#video').textContent,/Connection lost/)
 assert.ok(ops.every(o=>o[0]===69||o[0]===65&&[20,21].includes(o[3])))
 console.log(scenario,'passed')
}
