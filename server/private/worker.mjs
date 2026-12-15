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
*{box-sizing:border-box}
:root{color-scheme:dark;--mint:#9cf3c4;--muted:#c0c5d5;--line:#ffffff1c}
body{margin:0;background:#10121c;color:#faf6ef;font:14px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1220px;margin:auto;padding:0 clamp(14px,4vw,56px) 32px}
nav,header,footer,.key,.legend{display:flex;align-items:center;justify-content:space-between;gap:10px}
nav{height:70px;border-bottom:1px solid var(--line);font-size:12px}
a{color:inherit;text-decoration:none;display:flex;align-items:center;gap:9px}
a:hover,#detail{color:var(--mint)}
nav span{color:var(--muted);font-size:10px;letter-spacing:.16em;text-transform:uppercase}
header{margin:clamp(26px,6vh,68px) 0 6px}
h1{font:normal clamp(36px,5vw,60px)/1.1 Georgia,serif;letter-spacing:-.055em;margin:0}
select,#retry{border:1px solid #ffffff38;border-radius:7px;background:#181b28;color:inherit;padding:9px 12px;font:inherit;cursor:pointer}
select:focus-visible,#retry:focus-visible{outline:2px solid var(--mint)}
#stats{color:var(--muted);margin:0;font-size:14px}
#stats b{font-weight:550;color:#f8f4ee}
#calendar{margin:38px 0 19px}
.chart{display:grid;gap:clamp(2px,.28vw,4px);align-items:center;font-size:12px;color:var(--muted)}
.chart+.chart{margin-top:17px}
.month{white-space:nowrap;overflow:visible;padding-bottom:6px}
.avg{text-align:right;color:#d3d6e4;font-size:11px}
.cell{display:block;position:relative;width:100%;height:clamp(26px,4.6vh,44px);padding:0;border:none;border-radius:3px;cursor:pointer;touch-action:manipulation}
.cell:hover,.cell:focus-visible,.chosen{outline:2px solid white;outline-offset:0;z-index:1}
.bar{background:#fff;overflow:hidden}
.cell.bar::after{content:"";position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 0 0 1px #ffffff42;pointer-events:none}
.bar::before{content:"";position:absolute;inset:auto 0 0;height:var(--fill);background:var(--tone);border-radius:2px 2px 0 0}
.key i.bar{position:relative;width:11px;height:17px}
.cell.chosen,.cell:focus-visible{box-shadow:inset 0 0 0 2px #10121c}
#calendar.filtered .cell:not(.match):not(:hover):not(:focus-visible){opacity:.21}
#calendar.filtered .cell.match{outline:1px solid #ffffff4a}
.missing{background:repeating-linear-gradient(130deg,#1b1e2c,#1b1e2c 3px,#272b3b 3px,#272b3b 5px)}
.future{background:#181a24;cursor:default}
footer{flex-wrap:wrap;color:var(--muted);font-size:12px;gap:12px}
.legend{gap:12px;flex-wrap:wrap;justify-content:flex-start}
.legend span,.key button{display:inline-flex;align-items:center;gap:6px}
.key{gap:3px;flex-wrap:wrap}
.key button{border:1px solid transparent;background:none;color:#e4e9f6;font:inherit;padding:6px;cursor:pointer;border-radius:6px}
.key button:is(:hover,:focus-visible,[aria-pressed=true]){border-color:#8992aa;background:#ffffff0d}
i{display:inline-block;border-radius:3px;width:13px;height:13px}
#insights{display:flex;gap:12px 40px;border-top:1px solid var(--line);margin-top:18px;padding-top:16px;flex-wrap:wrap;font-size:13px;color:var(--muted)}
#insights:empty{display:none}
#insights b{color:#faf6ef;font-weight:600}
#insights+ #status{border:0;margin-top:12px;padding-top:0}

#detail{min-height:1.5em;font-size:13px}
#status{font-size:12px;color:var(--muted);margin:22px 0 0;padding-top:14px;border-top:1px solid var(--line)}
@media(max-width:740px){
.legend{gap:5px}.key button{padding:6px 3px;gap:4px}.legend i{width:10px;height:10px}
#insights{display:grid;gap:6px;font-size:12px;margin-top:10px;padding-top:10px}footer{gap:4px}
nav{height:48px}header{margin-top:20px}#calendar{margin:23px 0 15px}
.chart{font-size:10px;gap:2px}.cell{height:clamp(18px,3vh,27px);border-radius:2px}
#stats{font-size:12px}.month{padding-bottom:2px}footer{font-size:11px}#status{margin-top:14px}
}
</style></head><body><main>
<nav><a href="https://ronedawg69.github.io/api-experiment.html"><svg width="28" height="18" fill="none" stroke="#9cf3c4" stroke-width="2" aria-hidden="true"><path d="M0 10h6l4-7 6 13 5-9 3 3h5"/></svg>Cycle Signals</a><span>Private</span></nav>
<header><h1>Sleep calendar</h1><select id="year" aria-label="Calendar year"></select></header>
<p id="stats"></p>
<div id="calendar"></div>
<footer><div id="detail" aria-live="polite"></div>
<div class="legend"><div class="key" id="scale" role="group" aria-label="Highlight sleep duration"></div><span><i class="missing"></i>No record</span></div></footer>
<div id="insights"></div>
<p id="status" role="status">Loading full history…</p><button id="retry" hidden>Retry history</button>
<noscript>Enable JavaScript to view your sleep history.</noscript>
<script nonce="${nonce}">
const today = "${today}", dates = new Map();
const $ = id => document.getElementById(id);
const fmt = (date,options) => date.toLocaleDateString("en-GB",{timeZone:"UTC",...options});
const duration = m => Math.floor(m/60)+"h "+String(m%60).padStart(2,"0")+"m";
const mean = vals => vals.length ? duration(Math.round(vals.reduce((a,b)=>a+b,0)/vals.length)) : "—";
const bands=["Under 6h","6–7h","7–8h","8h+"];
const band=m=>m<360?1:m<420?2:m<480?3:4;
// Ten hours is the visual ceiling. Keep the original minutes for details and averages.
function paintBar(el,minutes) {
  const ratio=Math.min(1,Math.max(0,minutes/600));
  el.classList.add("bar");
  el.style.setProperty("--fill",ratio*100+"%");
  // Stronger changes across typical nights, with white at 0h and forest green at 10h.
  const stops=[[0,255,255,255],[4,184,239,205],[6,89,201,134],[8,5,137,74],[10,0,59,32]];
  const hours=ratio*10;
  const i=stops.findIndex((s,j)=>j>0 && hours<=s[0]);
  const a=stops[i-1], b=stops[i], t=(hours-a[0])/(b[0]-a[0]);
  const rgb=[1,2,3].map(k=>Math.round(a[k]+(b[k]-a[k])*t));
  el.style.setProperty("--tone","rgb("+rgb.join(",")+")");
}
let selected=0;
function filterDays(){
  $("calendar").classList.toggle("filtered",!!selected);
  for(const cell of $("calendar").querySelectorAll(".cell")){
    cell.classList.toggle("match",!!selected&&cell.classList.contains("c"+selected));
  }
  [...$("scale").children].forEach((button,i)=>button.setAttribute("aria-pressed",String(selected===i+1)));
}
bands.forEach((label,i)=>{
  const button=document.createElement("button");
  const swatch=document.createElement("i");
  paintBar(swatch,[270,390,450,540][i]);
  button.append(swatch,label);
  button.title="Highlight "+["under 6 hours","6 to under 7 hours","7 to under 8 hours","8 hours or more"][i];
  button.onclick=()=>{selected=selected===i+1?0:i+1;filterDays()};
  $("scale").append(button);
});
const narrow = matchMedia("(max-width:740px)");
const dayMs = 86400000, weekdays = ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"];
let year = Number(today.slice(0,4)), cursor, chosen;
const axis = date => (new Date(date).getUTCDay()+6)%7;
const iso = ms => new Date(ms).toISOString().slice(0,10);
const yearBox = $("year");
function describe(key) {
  const d = new Date(key);
  return fmt(d,{weekday:"long",day:"numeric",month:"short",year:"numeric"})+" · "+
    (dates.has(key)?duration(dates.get(key)):cursor?"Loading…":"No record");
}
function highlight(key) {
  $("calendar").querySelector(".chosen")?.classList.remove("chosen");
  if(key) $("d"+key)?.classList.add("chosen");
  const pct=key&&dates.has(key)?Math.min(100,Math.floor(dates.get(key)/6)):null;
  $("detail").textContent=key?describe(key)+(pct===null?"":" · "+pct+"% full"):"Select a day to see sleep time";
}
function draw() {
  const values = [], byDay = weekdays.map(()=>[]);
  let last;
  for(const [key,m] of dates) if(Number(key.slice(0,4))===year) {
    values.push(m);byDay[axis(key)].push(m);
    if(!last || key>last)last=key;
  }
  const pct=values.length?Math.round(values.filter(v=>v>=480).length*100/values.length)+"%":"—";
  $("stats").innerHTML="<b>"+mean(values)+"</b> average &nbsp; · &nbsp; <b>"+values.length+"</b> nights &nbsp; · &nbsp; <b>"+pct+"</b> at 8h+";
  const work=byDay.slice(0,5).flat(), weekend=byDay.slice(5).flat();
  const low=a=>Math.round(100*a.filter(m=>m<360).length/a.length)+"%";
  $("insights").innerHTML=!cursor && work.length>=5 && weekend.length>=5 ?
    "<span><b>Average sleep</b> &nbsp; Weekdays "+mean(work)+" · Weekends "+mean(weekend)+"</span>"+
    "<span><b>Under 6h</b> &nbsp; Weekdays "+low(work)+" · Weekends "+low(weekend)+"</span>" : "";
  const small=narrow.matches, span=small?6:12;
  const container=$("calendar");
  container.replaceChildren();
  for(let month=0;month<12;month+=span){
    const start=Date.UTC(year,month,1), end=Date.UTC(year,month+span,1);
    const origin=start-axis(start)*dayMs, cols=Math.ceil((end-origin)/(7*dayMs));
    const chart=document.createElement("div");
    chart.className="chart";
    chart.style.gridTemplateColumns=(small?"25px":"38px")+" repeat("+cols+",minmax(0,1fr))"+(small?"":" 58px");
    function label(text,col,row,cls=""){
      const item=document.createElement("span");
      item.textContent=text;item.className=cls;
      item.style.gridColumn=col;item.style.gridRow=row;chart.append(item);
    }
    weekdays.forEach((d,i)=>{
      label(d,1,i+2);
      if(!small)label(mean(byDay[i]),cols+2,i+2,"avg");
    });
    if(!small)label("Avg",cols+2,1,"month avg");
    for(let ms=start;ms<end;ms+=dayMs){
      const key=iso(ms), col=Math.floor((ms-origin)/(7*dayMs))+2;
      if(key.endsWith("-01"))label(fmt(new Date(ms),{month:"short"}).slice(0,3),col,1,"month");
      const future=key>today, m=dates.get(key);
      const cell=document.createElement(future?"span":"button");
      cell.className="cell "+(future?"future":m==null?"missing":"c"+band(m));
      if(!future && m!=null)paintBar(cell,m);
      cell.id="d"+key;cell.style.gridRow=axis(ms)+2;cell.style.gridColumn=col;
      if(!future){
        cell.setAttribute("aria-label",describe(key));
        cell.tabIndex=key===(chosen||last||today)?0:-1;
        cell.onpointerenter=()=>highlight(key);
        cell.onfocus=cell.onclick=()=>{
          container.querySelector('[tabindex="0"]')?.setAttribute("tabindex","-1");
          cell.tabIndex=0;chosen=key;highlight(key);
        };
        cell.onkeydown=e=>{
          const days={ArrowLeft:-7,ArrowRight:7,ArrowUp:-1,ArrowDown:1}[e.key];
          if(days){e.preventDefault();$("d"+iso(ms+dayMs*days))?.focus()}
        };
      }
      chart.append(cell);
    }
    container.append(chart);
  }
  filterDays();
  container.onpointerleave=()=>highlight(chosen||last);
  highlight(chosen||last);
}
function add(packet) {
  cursor=packet.cursor;
  for(const [date,m] of packet.nights) dates.set(date,Math.max(dates.get(date)??0,m));
  const years=[...new Set([today,...dates.keys()].map(d=>d.slice(0,4)))].sort().reverse();
  yearBox.replaceChildren(...years.map(y=>new Option(y,y)));
  yearBox.value=String(year);
  draw();
  $("status").textContent=(cursor?"Loading full history… · ":"")+"White = 0h · Dark green = 10h+ · London wake dates · Naps excluded";
}
yearBox.onchange=()=>{year=Number(yearBox.value);chosen=null;draw()};
narrow.addEventListener("change",draw);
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
