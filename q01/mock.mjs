import w from './worker.mjs'
import assert from 'node:assert/strict'
import {timingSafeEqual} from 'node:crypto'
crypto.subtle.timingSafeEqual=timingSafeEqual
let count=0
global.fetch=async (url,opts)=>{count++;assert.equal(opts.headers.Authorization,'Bearer fixture');assert.equal(JSON.parse(opts.body.get('session')).model,'gpt-realtime-mini');return new Response('v=0 mock')}
const env={Q01_PASS:'x'.repeat(22),OPENAI_API_KEY:'fixture'}
const call=(pass=env.Q01_PASS,origin='https://example.com',body='v=0\r\nm=audio 9')=>w.fetch(new Request('https://example.com/call',{method:'POST',headers:{Origin:origin,Authorization:'Bearer '+pass,'Content-Type':'application/sdp'},body}),env)
assert.equal((await call('bad')).status,403)
assert.equal((await call(undefined,'https://other.example')).status,403)
assert.equal((await call(undefined,undefined,'bad')).status,400)
assert.equal(await (await call()).text(),'v=0 mock')
assert.equal((await call()).status,429)
assert.equal(count,1)
const page = await (await w.fetch(new Request('https://example.com/'),env)).text()
assert.ok(page.includes('Check audio locally'))
assert.ok(!page.includes(env.Q01_PASS))
assert.ok(!page.includes('OPENAI_API_KEY'))
console.log('Q01 fixture checks passed')

const g={Q01_PASS:env.Q01_PASS,GEMINI_API_KEY:'fake-gemini'}
const talk=(auth=g.Q01_PASS)=>w.fetch(new Request('https://example.com/gemini',{method:'POST',headers:{Origin:'https://example.com',Authorization:'Bearer '+auth,'Content-Type':'application/json'},body:'{}'}),g)
global.fetch=async (url,opts)=>{
 assert.ok(url.endsWith('/auth_tokens'))
 assert.equal(opts.headers['x-goog-api-key'],g.GEMINI_API_KEY)
 assert.equal(JSON.parse(opts.body).uses,1)
 return Response.json({name:'auth_tokens/mock'})
}
assert.equal((await talk('bad')).status,403)
const live=await (await talk()).json()
assert.equal(live.token,'auth_tokens/mock')
assert.equal((await talk()).status,429)
assert.ok(!page.includes('GEMINI_API_KEY'))
console.log('Gemini auth tests passed')
