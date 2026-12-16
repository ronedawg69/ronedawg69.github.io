import assert from "node:assert/strict";
import worker from "../server/private/worker.mjs";

const env = {
  CYCLE_SIGNALS_OWNER_EMAIL: "owner@example.test",
  GOOGLE_CLIENT_ID: "example-id",
  GOOGLE_CLIENT_SECRET: "example-secret",
  GOOGLE_REFRESH_TOKEN: "example-refresh"
};
const request = new Request("https://example.test/");
const context = email => ({access: {getIdentity: async () => ({email})}});
const date = new Intl.DateTimeFormat("sv-SE", {timeZone: "Europe/London"}).format(new Date());

let requests = 0;
globalThis.fetch = async (url, options) => {
  requests++;
  assert.equal(options.redirect,"manual");
  if (requests === 1) {
    assert.equal(String(url), "https://oauth2.googleapis.com/token");
    assert.equal(options.body.get("refresh_token"), env.GOOGLE_REFRESH_TOKEN);
    return Response.json({access_token: "example-token"});
  }

  assert.equal(url.pathname, "/v4/users/me/dataTypes/sleep/dataPoints:reconcile");
  assert.match(url.searchParams.get("filter"), /sleep\.interval\.end_time/);
  assert.equal(options.headers.Authorization, "Bearer example-token");
  const sleep = (mainSleep, minutesAsleep) => ({
    sleep: {metadata: {mainSleep}, interval: {endTime: date + "T08:00:00Z"}, summary: {minutesAsleep}}
  });
  return requests === 2
    ? Response.json({nextPageToken: "example-page", dataPoints: [sleep(false, "500")]})
    : (assert.equal(url.searchParams.get("pageToken"), "example-page"),
       Response.json({dataPoints: [sleep(true, "407")]}));
};

assert.equal((await worker.fetch(request, env)).status, 403);
assert.equal((await worker.fetch(request, env, context("other@example.test"))).status, 403);
assert.equal((await worker.fetch(request, {}, context(env.CYCLE_SIGNALS_OWNER_EMAIL))).status, 403);
assert.equal((await worker.fetch(request, {...env, GOOGLE_REFRESH_TOKEN: ""}, context(env.CYCLE_SIGNALS_OWNER_EMAIL))).status, 503);
assert.equal(requests, 0);

const response = await worker.fetch(request, env, context(env.CYCLE_SIGNALS_OWNER_EMAIL));
assert.equal(response.status, 200);
assert.equal(response.headers.get("cache-control"), "private, no-store");
const html = await response.text();
assert.ok(html.includes(JSON.stringify([date,407])));
assert.match(html,/Sleep calendar/);
const script = html.match(/<script nonce="([^"]+)">([\s\S]+?)<\/script>/);
assert.ok(response.headers.get("Content-Security-Policy").includes("nonce-"+script[1]));
new Function(script[2]);
assert.doesNotMatch(html, /8h 20m|example-token/);
assert.equal(requests, 3);
const initial = JSON.parse(script[2].match(/add\((\{"nights":.*\})\);/)[1]);
assert.equal(initial.details[date].stages,null);
assert.equal(initial.details[date].start,null);
assert.equal(initial.details[date].awake,null);
const cursor = initial.cursor;
const more = body => new Request("https://example.test/history",{method:"POST",headers:{"X-Sleep-History":"1"},body});
const owner = context(env.CYCLE_SIGNALS_OWNER_EMAIL);
assert.equal((await worker.fetch(more(cursor),env,context("other@example.test"))).status,403);
assert.equal((await worker.fetch(more("invalid"),env,owner)).status,400);
assert.equal(requests,3);
let pages = 0;
globalThis.fetch = async (url,opts) => {
  if (opts.method === "POST") return Response.json({access_token:"example-token"});
  assert.match(url.searchParams.get("filter"),/1899-12-31/);
  assert.equal(url.searchParams.get("pageToken"),pages ? "opaque-"+pages : null);
  pages++;
  const sleep = {metadata:{mainSleep:true},interval:{startTime:"2008-06-06T15:42:00Z",endTime:"2008-06-06T23:42:00Z"},summary:{minutesAsleep:427,minutesAwake:"53",stagesSummary:[{type:"LIGHT",minutes:"247"},{type:"REM",minutes:100},{type:"DEEP",minutes:80}]}};
  return Response.json({dataPoints:[{sleep}],nextPageToken:pages<10?"opaque-"+pages:null});
};
const old = await (await worker.fetch(more(cursor),env,owner)).json();
assert.deepEqual(old.nights,[["2008-06-07",427]]);
assert.deepEqual(old.details["2008-06-07"],{start:1002,wake:42,awake:53,stages:[80,247,100]});
assert.equal(pages,8);
assert.ok(old.cursor && !old.cursor.includes("opaque-"));
const last = await (await worker.fetch(more(old.cursor),env,owner)).json();
assert.equal(pages,10);
assert.equal(last.cursor,null);

globalThis.fetch = async () => new Response("provider error body", {status: 401});
const failed = await worker.fetch(request, env, context(env.CYCLE_SIGNALS_OWNER_EMAIL));
assert.equal(failed.status, 502);
assert.doesNotMatch(await failed.text(), /provider error body/);
console.log("PASS owner access, missing configuration, Google refresh, sleep pagination and provider failure.");

const query=(end="2020-02-02")=>new Request("https://example.test/signals",{method:"POST",headers:{"X-Sleep-History":"1"},body:JSON.stringify({start:"2020-01-01",end})});
assert.equal((await worker.fetch(query(),env,context("other"))).status,403);
assert.equal((await worker.fetch(query("2021-01-01"),env,owner)).status,400);
const fixtureDate={year:2020,month:1,day:2};
globalThis.fetch=async (url,opts)=>{
  if(typeof url==="string")return Response.json({access_token:"test"});
  if(url.pathname.includes("/steps/")){
    assert.equal(opts.method,"POST");
    assert.equal(JSON.parse(opts.body).range.start.date.day,1);
    return Response.json({rollupDataPoints:[{civilStartTime:{date:fixtureDate},steps:{countSum:"0"}}]});
  }
  if(url.pathname.includes("/exercise/"))return Response.json({dataPoints:[{exercise:{exerciseType:"RUNNING",interval:{startTime:"2020-01-02T12:00:00Z",endTime:"2020-01-02T12:30:00Z"}}}]});
  if(url.pathname.includes("variability"))return Response.json({dataPoints:[{dailyHeartRateVariability:{date:fixtureDate,averageHeartRateVariabilityMilliseconds:62.5}}]});
  return Response.json({dataPoints:[{dailyRestingHeartRate:{date:fixtureDate,beatsPerMinute:"55"}}]});
};
const result=await worker.fetch(query(),env,owner);
assert.equal(result.headers.get("Cache-Control"),"private, no-store");
const payload=await result.json();
assert.deepEqual(payload.missing,[]);
const row=payload.rows["2020-01-02"];
assert.deepEqual([row.steps,row.pulse,row.hrv,row.workouts[0][1]],[0,55,62.5,1800]);
const client=script[2];
const fn=new Function("dates","sessions","health","today","weekdays","axis","clock",client.slice(client.indexOf("const workoutsOn="),client.indexOf("const selectedWorkouts="))+client.slice(client.indexOf("const allKeys="),client.indexOf("function download("))+"return [csvText(false),csvText(true)]");
const [daily,gym]=fn(new Map([["2020-01-01",401]]),new Map(),new Map(Object.entries(payload.rows)),"2020-01-02",["Wed"],()=>0,String);
assert.equal(daily.trim().split("\r\n").length,3);
assert.ok(daily.trim().split("\r\n").every(s=>s.split(",").length===16));
assert.match(daily,/,0,55,62.5,1,1800,RUNNING,1/);
assert.match(gym,/RUNNING,.*Z,1800/);
console.log("PASS signals access, duration, zero vs missing, CSV union, dates and units.");

const exportClient=new Function("document","URL","csvText","today","complete","setTimeout",client.slice(client.indexOf("function download("),client.indexOf('$("dailyFile").onclick'))+";return download");
let saved=null;
const makeLink=()=>({click(){saved=this.download},remove(){}});
const fakeDoc={createElement:makeLink,body:{append(){}}};
let blob;
const fakeURL={createObjectURL:b=>{blob=b;return "blob:local"},revokeObjectURL(){}};
const trySave=ok=>exportClient(fakeDoc,fakeURL,workouts=>workouts?gym:daily,"2020-01-02",ok,cb=>cb());
trySave(false)(false);
assert.equal(saved,null);
trySave(true)(false);
assert.equal(saved,"cycle-signals-daily-2020-01-02.csv");
assert.equal(await blob.text(),daily);
trySave(true)(true);
assert.equal(saved,"cycle-signals-workouts-2020-01-02.csv");
assert.equal(await blob.text(),gym);
const union=new Function(client.slice(client.indexOf("function unionSeconds("),client.indexOf("const selectedWorkouts="))+"return unionSeconds")();
assert.equal(union([row.workouts[0],row.workouts[0]]),1800);
const prevFetch=globalThis.fetch;
globalThis.fetch=(url,options)=>String(url).includes("/exercise/")?new Response("private failure",{status:503}):prevFetch(url,options);
const partial=await (await worker.fetch(query(),env,owner)).json();
assert.deepEqual(partial.missing,["workouts"]);
assert.equal(partial.rows["2020-01-02"].pulse,55);
console.log("PASS overlap handling, partial responses, export guard, CSV filenames and blob contents.");
