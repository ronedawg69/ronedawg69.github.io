const sleepEndpoint = "https://health.googleapis.com/v4/users/me/dataTypes/sleep/dataPoints:reconcile";
const londonDate = new Intl.DateTimeFormat("sv-SE", {timeZone: "Europe/London"});
const day = 86_400_000;

async function loadSleep(env, start, end, pageToken) {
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

  const url = new URL(sleepEndpoint);
  // UTC padding covers London summer time. Assign wake dates in London below.
  const earliest = new Date(Date.parse(start) - 3600000).toISOString();
  url.searchParams.set("filter", 'sleep.interval.end_time >= "' + earliest + '" AND sleep.interval.end_time < "' + end + 'T00:00:00Z"');
  url.searchParams.set("pageSize", "25");
  url.searchParams.set("fields", "nextPageToken,dataPoints(sleep(interval(endTime),metadata(mainSleep),summary(minutesAsleep)))");
  if (pageToken) url.searchParams.set("pageToken", pageToken);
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
    if (!nextPageToken) return {nights: [...nights]};
    if (page === 7) return {nights: [...nights], nextPageToken};
    url.searchParams.set("pageToken", nextPageToken);
  }
}

// Carry only the next query position across requests. No stored history or exposed provider tokens.
const enc = new TextEncoder();
async function cursorKey(env) {
  const bytes = await crypto.subtle.digest("SHA-256", enc.encode("sleep-v1:" + env.GOOGLE_CLIENT_SECRET));
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt","decrypt"]);
}
async function seal(env, data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = enc.encode(JSON.stringify({...data, expires: Date.now()+3600000}));
  const cipher = await crypto.subtle.encrypt({name:"AES-GCM",iv},await cursorKey(env),payload);
  return btoa(String.fromCharCode(...iv, ...new Uint8Array(cipher)));
}
async function unseal(env, text) {
  const bytes = Uint8Array.from(atob(text), c => c.charCodeAt(0));
  const plain = await crypto.subtle.decrypt({name:"AES-GCM",iv:bytes.slice(0,12)},await cursorKey(env),bytes.slice(12));
  const data = JSON.parse(new TextDecoder().decode(plain));
  if (data.expires < Date.now()) throw new Error("Expired");
  return data;
}

function showSleep(packet,today,nonce) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#10121c"><title>Sleep calendar · Cycle Signals</title>
<style>
*{box-sizing:border-box} :root{color-scheme:dark;--ink:#faf6ef;--gold:#f5d898;--muted:#b0b4cb;--line:#ffffff1c}
body{margin:0;background:radial-gradient(ellipse 740px 470px at 72% 0,#252748,transparent),#10121c;color:var(--ink);font:14px/1.45 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1010px;margin:auto;padding:0 32px 56px}
nav,.intro,.tools,.legend,.month-head,footer{display:flex;align-items:center;justify-content:space-between;gap:12px}
nav{height:72px;border-bottom:1px solid var(--line);font-size:12px}
a{color:var(--ink);text-decoration:none}a:hover{color:var(--gold)}
nav a{display:flex;align-items:center;gap:10px;font-weight:600;letter-spacing:.04em}
nav span,small,.tag,.week{font-size:10px;letter-spacing:.15em;text-transform:uppercase;color:var(--muted)}
nav span:before{content:"";display:inline-block;background:#91deca;width:6px;height:6px;border-radius:50%;margin:0 8px 1px 0}
.intro{padding:32px 0 24px}.tag{color:var(--gold)}h1,h2,p{margin:0}
h1{font:normal clamp(39px,6.2vw,72px)/1.1 Georgia,serif;letter-spacing:-.055em;margin:7px 0}
.sky{width:29%;max-width:250px;height:auto;flex:none}
#status,footer,.month-head p,.legend{font-size:12px;color:var(--muted)}
.stats{display:grid;grid-template-columns:repeat(3,1fr);padding:19px 0;border-block:1px solid var(--line)}
.stats div+div{border-left:1px solid var(--line);padding-left:clamp(12px,4vw,50px)}
.stats b{display:block;font:normal clamp(24px,3.1vw,36px) Georgia,serif;letter-spacing:-.03em;margin-top:3px}
.tools{padding:20px 0;flex-wrap:wrap}.legend{gap:8px}.scale{display:flex;gap:3px}
i{display:inline-block;width:16px;height:13px;border-radius:3px}
.c1{background:#2a345e}.c2{background:#445892}.c3{background:#888ed1}.c4{background:#c2afe2}.c5{background:#efbba7}.c6{background:#f9d993}
.c3,.c4,.c5,.c6{color:#121329}
.missing{background:repeating-linear-gradient(135deg,#171a27,#171a27 4px,#202333 4px,#202333 5px);border:1px solid var(--line);color:#969bb2}
button,select{border:1px solid #ffffff38;border-radius:8px;background:#1b1e2f;color:var(--ink);padding:10px 13px;font:inherit;cursor:pointer}
button:hover,select:hover{border-color:var(--gold)}:focus-visible{outline:2px solid var(--gold);outline-offset:3px}
.month{scroll-margin-top:16px;margin-bottom:36px}.month-head{padding:10px 0}
h2{font:normal 29px Georgia,serif;letter-spacing:-.03em}
.week,.grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:7px}
.week{padding:8px 0 10px;text-align:center}.week span:nth-child(n+6){color:var(--gold)}
.tile{border-radius:10px;padding:9px 11px;display:flex;flex-direction:column;justify-content:space-between;min-height:78px;box-shadow:inset 0 1px 0 #ffffff12}
.tile time{font-size:12px;font-weight:550;opacity:.9}
.tile strong{font-size:clamp(14px,1.9vw,21px);font-weight:600;letter-spacing:-.04em;align-self:flex-end}
.tile:hover{outline:1px solid var(--ink);outline-offset:1px}
.today{outline:2px solid var(--gold);outline-offset:2px}
.future{color:#676d86;background:#151824;box-shadow:none}
footer{border-top:1px solid var(--line);padding:20px 0}
@media(max-width:680px){
main{padding:0 13px 35px}nav{height:57px}.intro{padding:22px 0}.sky{width:21%}h1{font-size:clamp(31px,8.6vw,50px)}
small,.tag,nav span,.week{font-size:9px;letter-spacing:.07em}.stats b{font-size:clamp(18px,5vw,26px)}
.stats div+div{padding-left:9px}.stats{padding:14px 0}.week,.grid{gap:4px}
.tile{padding:6px 2px;min-height:58px;border-radius:6px;align-items:center}
.tile time{font-size:10px}.tile strong{align-self:center;font-size:clamp(10px,2.8vw,15px);letter-spacing:-.055em}
.today{outline-offset:0}.tools{padding:16px 0 10px}.legend{font-size:11px;gap:5px}
i{width:12px;height:11px}h2{font-size:24px}.month-head p,footer{font-size:11px}.month{margin-bottom:23px}select{font-size:12px}
}
</style></head><body><main id="top">
<nav><a href="https://ronedawg69.github.io/api-experiment.html"><svg width="29" height="18" fill="none" stroke="#f5d898" stroke-width="2" aria-hidden="true"><path d="M0 10h6l4-7 6 13 5-9 3 3h5"/></svg>Cycle Signals</a><span>Private</span></nav>
<div class="intro"><div><div class="tag">Google Health &nbsp; / &nbsp; Main sleep</div><h1>Sleep calendar</h1>
<p id="status" role="status">Loading sleep history…</p><button id="retry" hidden>Retry history</button></div>
<svg class="sky" viewBox="0 0 250 114" aria-hidden="true">
<defs><linearGradient id="moon" x2=".4" y2="1"><stop stop-color="#fff4ce"/><stop offset="1" stop-color="#eead80"/></linearGradient><radialGradient id="halo"><stop stop-color="#efbb92" stop-opacity=".21"/><stop offset="1" stop-color="#efbb92" stop-opacity="0"/></radialGradient></defs>
<circle cx="135" cy="55" r="62" fill="url(#halo)"/>
<g fill="none" stroke="#c9bdea" stroke-width=".8" opacity=".45" transform="rotate(-14 130 56)"><ellipse cx="130" cy="56" rx="115" ry="28"/><ellipse cx="130" cy="56" rx="94" ry="44" stroke-dasharray="2 5"/></g>
<path fill="url(#moon)" d="M148 16a40 40 0 1 0 23 64A41 41 0 0 1 148 16"/>
<g fill="#faf1da"><path d="M63 15l2 9 8 2-8 2-2 9-2-9-8-2 8-2zm135 46 1.8 7 6 2-6 2-1.8 7-2-7-6-2 6-2z"/><circle cx="35" cy="95" r="2.7"/><circle cx="178" cy="29" r="2"/><circle cx="92" cy="83" r="1.5"/><circle cx="226" cy="16" r="1.5"/></g></svg></div>
<div class="stats"><div><small>Average sleep</small><b id="avg">—</b></div><div><small>Nights logged</small><b id="count">—</b></div><div><small>8h or more</small><b id="eight">—</b></div></div>
<div class="tools"><div class="legend"><span>&lt;5h</span><span class="scale" id="scale"></span><span>9h+</span> &nbsp; <i class="missing"></i> No record</div>
<select id="jump" aria-label="Jump to month"><option value="">Jump to month</option></select></div>
<div id="calendar"></div><noscript>Enable JavaScript to view your sleep history.</noscript>
<footer><span>Wake dates in London time · Naps excluded</span><a href="#top">Back to top ↑</a></footer>
<script nonce="${nonce}">
const today = "${today}", dates = new Map(), months = new Set();
const $ = id => document.getElementById(id);
const fmt = (date,options) => date.toLocaleDateString("en-GB",{timeZone:"UTC",...options});
const duration = m => Math.floor(m/60)+"h "+String(m%60).padStart(2,"0")+"m";
const mean = vals => vals.length ? duration(Math.round(vals.reduce((a,b)=>a+b,0)/vals.length)) : "—";
const bounds = ["Under 5h","5h to under 6h","6h to under 7h","7h to under 8h","8h to under 9h","9h or more"];
$("scale").innerHTML = bounds.map((s,i)=>'<i class="c'+(i+1)+'" title="'+s+'"></i>').join("");
function renderMonth(key) {
  const first = new Date(key+"-01T00:00:00Z");
  const length = new Date(Date.UTC(first.getUTCFullYear(),first.getUTCMonth()+1,0)).getUTCDate();
  const label = fmt(first,{month:"long",year:"numeric"});
  let grid = "", values = [];
  for(let n=1;n<=length;n++) {
    const date = key+"-"+String(n).padStart(2,"0");
    const m = dates.get(date), future = date>today;
    const tone = future ? "future" : m==null ? "missing" : "c"+Math.min(6,Math.max(1,Math.floor(m/60)-3));
    const full = fmt(new Date(date),{weekday:"long",day:"numeric",month:"long",year:"numeric"});
    const text = m!=null ? duration(m) : future ? "" : "No record";
    if(m!=null) values.push(m);
    const pos = n===1 ? ' style="grid-column:'+((first.getUTCDay()+6)%7+1)+'"' : "";
    grid+='<div role="img" aria-label="'+full+' '+text+'" title="'+full+' · '+text+'" class="tile '+tone+(date===today?" today":"")+'"'+pos+'><time datetime="'+date+'">'+n+'</time><strong>'+(m!=null?text:future?"":"–")+'</strong></div>';
  }
  let section = $(key);
  if(!section) {
    section = document.createElement("section");
    section.className="month";section.id=key;
    const next = [...$("calendar").children].find(el=>el.id<key);
    $("calendar").insertBefore(section,next||null);
    months.add(key);
    $("jump").add(new Option(label,key),[...months].sort().reverse().indexOf(key)+1);
  }
  section.innerHTML='<div class="month-head"><h2>'+label+'</h2><p>'+values.length+' logged · '+mean(values)+' avg</p></div><div class="week" aria-hidden="true">'+
    ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"].map(d=>"<span>"+d+"</span>").join("")+'</div><div class="grid">'+grid+'</div>';
}
let cursor;
function add(packet) {
  cursor = packet.cursor;
  const dirty = new Set([today.slice(0,7)]);
  for(const [date,m] of packet.nights) {
    dates.set(date,Math.max(dates.get(date)??0,m));
    dirty.add(date.slice(0,7));
  }
  for(const k of [...dirty].sort().reverse())renderMonth(k);
  const values = [...dates.values()];
  $("avg").textContent=mean(values);
  $("count").textContent=values.length.toLocaleString("en-GB");
  $("eight").textContent=values.length?Math.round(100*values.filter(m=>m>=480).length/values.length)+"%":"—";
  const first = [...dates.keys()].sort()[0];
  const pretty = d=>fmt(new Date(d),{day:"numeric",month:"short",year:"numeric"});
  $("status").textContent=cursor?"Loading full history…":first?pretty(first)+" – "+pretty(today):"No main sleep sessions found.";
}
$("jump").onchange = function(){if(this.value)$(this.value).scrollIntoView();this.value=""};
const pause = ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function historyLoad() {
  $("retry").hidden=true;
  let failures=0;
  while(cursor) {
    try {
      const response=await fetch("/history",{method:"POST",headers:{"X-Sleep-History":"1"},body:cursor,redirect:"error",cache:"no-store"});
      if(!response.ok)throw Error();
      add(await response.json());
      failures=0;
    } catch {
      if(++failures>2) {
        $("status").textContent="Partial history · Couldn’t load older nights.";
        $("retry").hidden=false;
        return;
      }
      await pause(1500*2**failures);
    }
  }
}
$("retry").onclick=historyLoad;
add(${JSON.stringify(packet)});
historyLoad();
</script></main></body></html>`;
}

export default {
  async fetch(request, env, ctx) {
    const nonce = crypto.randomUUID();
    const headers = {
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; connect-src 'self'; script-src 'nonce-" + nonce + "'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer"
    };
    const reply = (body, status, extra = {}) => new Response(body, {status, headers: {...headers, ...extra}});
    const path = new URL(request.url).pathname;
    if (!["/", "/history"].includes(path)) return reply("Not found", 404);
    const more = path === "/history";
    const method = more ? "POST" : "GET";
    if (request.method !== method) return reply("Method not allowed", 405, {Allow: method});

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

    const today = londonDate.format(new Date());
    const offset = n => new Date(Date.parse(today) + n * day).toISOString().slice(0,10);
    let position = {start: offset(-34), end: offset(1)};
    if (more) {
      if (request.headers.get("X-Sleep-History") !== "1") return reply("Forbidden",403);
      try {
        const body = await request.text();
        if (body.length > 16384) throw new Error();
        position = await unseal(env, body);
      } catch { return reply("Reload the calendar",400); }
    }
    try {
      const {start,end,pageToken} = position;
      const {nights,nextPageToken} = await loadSleep(env,start,end,pageToken);
      const next = nextPageToken ? {start,end,pageToken:nextPageToken} :
        start !== "1900-01-01" ? {start:"1900-01-01",end:start} : null;
      const packet = {nights, cursor:next ? await seal(env,next) : null};
      if (more) return reply(JSON.stringify(packet),200,{"Content-Type":"application/json"});
      return reply(showSleep(packet,today,nonce),200,{"Content-Type":"text/html; charset=utf-8"});
    } catch {
      return reply("Google Health sleep is temporarily unavailable. Check the Google consent and retry.", 502);
    }
  }
};
