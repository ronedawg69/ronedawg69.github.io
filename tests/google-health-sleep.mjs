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

// Exercise the same range calculation shipped in the private dashboard.
const bounds = new Function("const dayMs=86400000; return " +
  script[2].match(/function bounds\(today,period\)[\s\S]*?\n\}/)[0])();
function checkPeriod(today, period, start, end=today) {
  assert.deepEqual(bounds(today, period), [Date.parse(start), Date.parse(end)]);
}
checkPeriod("2027-01-02","2026","2026-01-01","2026-12-31");
checkPeriod("2027-01-02","2027","2027-01-01");
checkPeriod("2027-01-02","12m","2026-01-03");
checkPeriod("2027-01-02","6m","2026-07-03");
checkPeriod("2027-01-02","3m","2026-10-03");
checkPeriod("2024-05-31","3m","2024-03-01");
checkPeriod("2024-02-29","12m","2023-03-01");
