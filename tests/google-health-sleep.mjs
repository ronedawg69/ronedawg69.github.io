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
  assert.equal(options.redirect, "manual");
  if (requests === 1) {
    assert.equal(String(url), "https://oauth2.googleapis.com/token");
    assert.equal(options.body.get("refresh_token"), env.GOOGLE_REFRESH_TOKEN);
    return Response.json({access_token: "example-token"});
  }

  assert.equal(url.pathname, "/v4/users/me/dataTypes/sleep/dataPoints:reconcile");
  assert.match(url.searchParams.get("filter"), /sleep\.interval\.civil_end_time/);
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
assert.match(html, /6h 47m/);
assert.doesNotMatch(html, /8h 20m|example-token/);
assert.equal(requests, 3);

globalThis.fetch = async () => new Response("provider error body", {status: 401});
const failed = await worker.fetch(request, env, context(env.CYCLE_SIGNALS_OWNER_EMAIL));
assert.equal(failed.status, 502);
assert.doesNotMatch(await failed.text(), /provider error body/);
for (const redirectAt of [1, 2]) {
  let attempts = 0;
  globalThis.fetch = async (url, options) => {
    attempts++;
    assert.equal(options.redirect, "manual");
    if (attempts === redirectAt) return Response.redirect("https://example.test/unexpected", 302);
    return Response.json({access_token: "example-token"});
  };
  const result = await worker.fetch(request, env, context(env.CYCLE_SIGNALS_OWNER_EMAIL));
  assert.equal(result.status, 502);
  assert.equal(attempts, redirectAt);
  assert.doesNotMatch(await result.text(), /unexpected|example-token/);
}
console.log("PASS redirect rejection, owner access, missing configuration, Google refresh, sleep pagination and provider failure.");
