const sleepEndpoint = "https://health.googleapis.com/v4/users/me/dataTypes/sleep/dataPoints:reconcile";
const londonDate = new Intl.DateTimeFormat("sv-SE", {timeZone: "Europe/London"});
const day = 86_400_000;

async function loadSleep(env) {
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      refresh_token: env.GOOGLE_REFRESH_TOKEN
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(8000)
  });
  if (!tokenResponse.ok) throw new Error("Google authorization failed");
  const {access_token: token} = await tokenResponse.json();
  if (!token) throw new Error("Google access token missing");

  const today = Date.parse(londonDate.format(new Date()));
  const start = new Date(today - 13 * day).toISOString().slice(0, 10);
  const end = new Date(today + day).toISOString().slice(0, 10);
  const url = new URL(sleepEndpoint);
  url.searchParams.set("filter", `sleep.interval.civil_end_time >= "${start}" AND sleep.interval.civil_end_time < "${end}"`);
  url.searchParams.set("pageSize", "25");

  const nights = new Map();
  for (let page = 0; page < 8; page++) {
    const response = await fetch(url, {
      headers: {Authorization: `Bearer ${token}`},
      redirect: "manual",
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error("Google sleep request failed");
    const {dataPoints = [], nextPageToken} = await response.json();
    for (const {sleep} of dataPoints) {
      const minutes = sleep?.summary?.minutesAsleep;
      const wakeTime = Date.parse(sleep?.interval?.endTime);
      if (!sleep?.metadata?.mainSleep || !/^\d+$/.test(String(minutes)) ||
          !Number.isSafeInteger(Number(minutes)) || !Number.isFinite(wakeTime)) continue;
      const date = londonDate.format(wakeTime);
      if (date >= start && date < end && Number(minutes) > (nights.get(date) ?? -1)) {
        nights.set(date, Number(minutes));
      }
    }
    if (!nextPageToken) return [...nights].sort(([a], [b]) => b.localeCompare(a));
    url.searchParams.set("pageToken", nextPageToken);
  }
  throw new Error("Google sleep response exceeded pagination limit");
}

function showSleep(nights) {
  const rows = nights.map(([date, minutes]) =>
    `<tr><td>${date}</td><td>${Math.floor(minutes / 60)}h ${minutes % 60}m</td></tr>`
  ).join("");
  const content = rows
    ? `<table><thead><tr><th>Wake date</th><th>Time asleep</th></tr></thead><tbody>${rows}</tbody></table>`
    : "<p>No main sleep sessions found in the last 14 days.</p>";
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cycle Signals | Sleep</title><style>
body{font:1rem system-ui,sans-serif;margin:3rem auto;padding:0 1rem;max-width:36rem;color:#172520;background:#f7faf8}
table{width:100%;border-collapse:collapse}th,td{padding:.75rem;text-align:left;border-bottom:1px solid #c9d8cf}
</style><main><h1>Cycle Signals</h1><h2>Sleep over the last 14 days</h2>${content}</main></html>`;
}

export default {
  async fetch(request, env, ctx) {
    const headers = {
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer"
    };
    const reply = (body, status, extra = {}) => new Response(body, {status, headers: {...headers, ...extra}});
    if (new URL(request.url).pathname !== "/") return reply("Not found", 404);
    if (request.method !== "GET") return reply("Method not allowed", 405, {Allow: "GET"});

    const owner = env?.CYCLE_SIGNALS_OWNER_EMAIL?.trim().toLowerCase();
    let identity;
    try {
      identity = await ctx?.access?.getIdentity();
    } catch {
      return reply("Access denied", 403);
    }
    if (!owner || identity?.email?.toLowerCase() !== owner) return reply("Access denied", 403);
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.GOOGLE_REFRESH_TOKEN) {
      return reply("Google Health setup is incomplete.", 503);
    }

    try {
      return reply(showSleep(await loadSleep(env)), 200, {"Content-Type": "text/html; charset=utf-8"});
    } catch {
      return reply("Google Health sleep is temporarily unavailable. Check the Google consent and retry.", 502);
    }
  }
};
