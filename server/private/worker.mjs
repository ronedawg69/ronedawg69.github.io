const sleepEndpoint = "https://health.googleapis.com/v4/users/me/dataTypes/sleep/dataPoints:reconcile";
const londonDate = new Intl.DateTimeFormat("sv-SE", {timeZone: "Europe/London"});
const day = 86_400_000;

const localClock = new Intl.DateTimeFormat("en-GB", {timeZone:"Europe/London",hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
function clockMinutes(t) {
  if (!Number.isFinite(t)) return null;
  const [h,m] = localClock.format(t).split(":").map(Number);
  return h*60+m;
}
function minutesOrNull(x) {
  return /^\d+$/.test(String(x)) && Number.isSafeInteger(Number(x)) ? Number(x) : null;
}
function sessionDetails(sleep,wakeTime) {
  const start = Date.parse(sleep.interval.startTime);
  const summaries = Array.isArray(sleep.summary.stagesSummary) ? sleep.summary.stagesSummary : [];
  const stages = ["DEEP","LIGHT","REM"].map(name=>minutesOrNull(summaries.find(s=>s.type===name)?.minutes));
  return {
    start:start<wakeTime?clockMinutes(start):null, wake:clockMinutes(wakeTime),
    awake:minutesOrNull(sleep.summary.minutesAwake),
    stages:stages.every(v=>v!==null) && stages.some(Boolean) ? stages : null
  };
}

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
  url.searchParams.set("fields", "nextPageToken,dataPoints(sleep(interval(startTime,endTime),metadata(mainSleep),summary(minutesAsleep,minutesAwake,stagesSummary(type,minutes))))");
  if (pageToken) url.searchParams.set("pageToken", pageToken);
  const nights = new Map(), details = {};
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
        details[date]=sessionDetails(sleep,wakeTime);
      }
    }
    if (!nextPageToken) return {details,nights: [...nights]};
    if (page === 7) return {details,nights: [...nights], nextPageToken};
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
body{margin:0;background:#0d1416;color:#faf6ef;font:14px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1290px;margin:auto;padding:0 clamp(14px,4vw,56px) 32px}
nav,header,footer,.key,.legend{display:flex;align-items:center;justify-content:space-between;gap:10px}
nav{height:70px;border-bottom:1px solid var(--line);font-size:12px}
a{color:inherit;text-decoration:none;display:flex;align-items:center;gap:9px}
a:hover,#detail{color:var(--mint)}
nav span{color:var(--muted);font-size:10px;letter-spacing:.16em;text-transform:uppercase}
header{margin:clamp(18px,4.2vh,48px) 0 6px;flex-wrap:wrap}
h1{font:normal clamp(34px,4vw,54px)/1.1 Georgia,serif;letter-spacing:-.055em;margin:0}
select,#retry{border:1px solid #ffffff38;border-radius:7px;background:#162224;color:inherit;padding:9px 12px;font:inherit;cursor:pointer}
select:focus-visible,#retry:focus-visible{outline:2px solid var(--mint)}
#stats{color:var(--muted);margin:0;font-size:14px}
#stats b{font-weight:550;color:#f8f4ee}
#calendar{margin:26px 0 18px}
.chart{display:grid;gap:clamp(2px,.2vw,3px);align-items:center;font-size:12px;color:var(--muted)}
.chart+.chart{margin-top:17px}
.month{white-space:nowrap;overflow:visible}
.month-mean{color:var(--mint);font-size:clamp(10px,1.1vw,12px);font-weight:550;white-space:nowrap;padding-bottom:6px}
.month-mean.empty{color:#849494}
@media(max-width:860px){.month-mean{font-size:10px;letter-spacing:-.03em}}
.avg{text-align:right;color:#d3d6e4;font-size:11px}
.cell{display:block;position:relative;width:100%;height:clamp(17px,1.78vw,23px);padding:0;border:none;border-radius:3px;cursor:pointer;touch-action:manipulation}
.cell.bar{background:var(--tone);overflow:hidden}
#calendar.bars .cell{height:clamp(27px,4vh,39px)}
#calendar.bars .cell.bar{background:#003b20}
#calendar.bars .cell.bar::before{content:"";position:absolute;inset:auto 0 0;height:var(--fill);background:var(--tone)}
.cell.edge{border-left:2px solid #0d1416}
.cell.turn{border-top:2px solid #0d1416}
.cell:hover,.cell:focus-visible,.cell.chosen{outline:2px solid #ffda8c;outline-offset:1px;z-index:1}
.cell.chosen::after{content:"";position:absolute;inset:0;border:1px solid #101818;border-radius:inherit}
#calendar.filtered .cell:not(.match):not(:hover):not(:focus-visible){opacity:.21}
#calendar.filtered .cell.match:not(.chosen){box-shadow:0 0 0 1px #ffffff38}
.missing{background:repeating-linear-gradient(130deg,#192225,#192225 3px,#293336 3px,#293336 4px)}
.future{background:#121b1d;box-shadow:inset 0 0 0 1px #ffffff0a;cursor:default}
footer{flex-wrap:wrap;color:var(--muted);font-size:12px;gap:12px}
.legend{gap:12px;flex-wrap:wrap;justify-content:flex-start}
.legend span,.key button{display:inline-flex;align-items:center;gap:6px}
.controls,.switch,.readout,.ramp-labels{display:flex;align-items:center;gap:10px}
.switch{border:1px solid #ffffff29;border-radius:9px;padding:3px;gap:2px}
.switch button{background:transparent;color:var(--muted);border:none;border-radius:6px;font:inherit;font-size:13px;padding:7px 13px;cursor:pointer}
.switch [aria-pressed=true]{background:#b0f4cd;color:#09271e;font-weight:600}
.readout{justify-content:space-between;flex-wrap:wrap;margin-bottom:12px}
.ramp{width:clamp(210px,25vw,290px)}
#gradient{height:10px;border-radius:4px;position:relative;box-shadow:inset 0 0 0 1px #ffffff26}
#marker{width:3px;height:16px;border-radius:2px;position:absolute;top:-3px;transform:translateX(-50%);background:#ffda8c;box-shadow:0 0 0 1px #15201d}
.ramp-labels{justify-content:space-between;color:var(--muted);font-size:11px;margin-top:4px;gap:0}
.ramp-labels span{width:0;display:flex;justify-content:center;white-space:nowrap}
.ramp-labels span:first-child{justify-content:start}.ramp-labels span:last-child{justify-content:end}
.key{gap:5px;flex-wrap:wrap}
.key button[aria-pressed=true]{color:var(--mint);text-decoration:underline;text-underline-offset:3px}
#bandCount{font-size:12px;color:var(--mint)}
.chart .weekend{color:#e8f8f0;font-weight:600}
.chart .axis-active{color:#ffda8c}
#detail{font-variant-numeric:tabular-nums}

.key button{border:1px solid #ffffff24;background:none;color:#e4e9f6;font:inherit;padding:6px;cursor:pointer;border-radius:6px}
.key button:is(:hover,:focus-visible,[aria-pressed=true]){border-color:#8992aa;background:#ffffff0d}
i{display:inline-block;border-radius:3px;width:13px;height:13px}
#insights{display:flex;gap:12px 40px;border-top:1px solid var(--line);margin-top:18px;padding-top:16px;flex-wrap:wrap;font-size:13px;color:var(--muted)}
#insights:empty{display:none}
#insights b{color:#faf6ef;font-weight:600}
#insights+ #status{border:0;margin-top:12px;padding-top:0}

#detail{min-height:1.5em;font-size:13px}
#status{font-size:12px;color:var(--muted);margin:22px 0 0;padding-top:14px;border-top:1px solid var(--line)}
@media(max-width:740px){
.controls{gap:5px;flex-wrap:wrap}header{flex-wrap:wrap}.switch button,select{font-size:12px;padding:5px 8px}
header{row-gap:9px}.readout{gap:10px;margin-bottom:6px}.ramp{width:100%}
#calendar.bars .cell{height:clamp(19px,2.9vh,25px)}
.cell.edge{border-left-width:1px}.cell.turn{border-top-width:1px}
.legend{gap:5px}.key button{padding:6px 3px;gap:4px}.legend i{width:10px;height:10px}
#insights{display:grid;gap:6px;font-size:12px;margin-top:10px;padding-top:10px}footer{gap:4px}
nav{height:48px}header{margin-top:20px}#calendar{margin:23px 0 15px}
.chart{font-size:10px;gap:2px}.cell{height:clamp(13px,2.25vh,22px);border-radius:2px}
#stats{font-size:12px}.month{padding-bottom:2px}footer{font-size:11px}#status{margin-top:14px}
}

:root{--aqua:#8de7c0;--sky:#82bcff;--lilac:#beacff;--sun:#ffd28a;--faint:#9cabab}
html{scroll-padding-top:12px}
nav div{display:flex;align-items:center;gap:20px}
nav div a{color:var(--mint)}
#explore{margin-top:36px;border-top:1px solid var(--line);padding-top:30px}
#explore[hidden]{display:none}
.exhead,.charthead,.inline,.exkey,.nightline{display:flex;align-items:center;flex-wrap:wrap;gap:10px}
.exhead,.charthead{justify-content:space-between}
.exhead h2{font:normal clamp(32px,4vw,46px)/1.1 Georgia,serif;letter-spacing:-.045em;margin:0}
#period,.sub,.exkey,.explainer{color:#a8b9b9;font-size:12px;line-height:1.55;margin:6px 0 0}
#range button,.mode button{font-size:12px;padding:7px 11px}
.panels{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;margin:18px 0}
.panel{background:linear-gradient(150deg,#162225,#111b1e 72%);border:1px solid #ffffff16;border-radius:16px;min-width:0;padding:clamp(16px,2.1vw,26px);display:flex;flex-direction:column}
.wide{grid-column:1/-1}
.panel h3{font-size:20px;line-height:1.3;letter-spacing:-.03em;margin:0;font-weight:550}
.kicker{color:var(--aqua);font-size:10px;text-transform:uppercase;font-weight:650;letter-spacing:.15em;margin-bottom:7px}
#scatter .kicker{color:var(--lilac)}#weekdist .kicker{color:var(--sun)}#staged .kicker{color:var(--sky)}
.plot{position:relative;min-width:0;margin:12px 0 4px;cursor:crosshair;touch-action:pan-y;outline-offset:3px}
.plot:focus-visible{outline:1px solid var(--mint)}
.plot svg{width:100%;display:block;overflow:visible}
.plot svg text{font:11px system-ui,sans-serif;font-variant-numeric:tabular-nums;fill:#acbec0}
.plot svg .em{font-weight:600;fill:#f4f7f5}
.exkey{gap:6px 16px;margin:0}
.exkey span{display:inline-flex;gap:6px;align-items:center}
.exkey i{width:9px;height:9px;border-radius:50%;background:var(--c)}
.exkey i.line{width:18px;height:3px;border-radius:2px}
.exkey i.diamond{border-radius:1px;transform:rotate(45deg)}
.bubble{position:absolute;max-width:calc(100% - 4px);pointer-events:none;z-index:4;box-shadow:0 8px 28px #0006;color:#142124;background:#f3faf7;padding:9px 12px;border-radius:8px;line-height:1.6;font-size:12px;white-space:pre-line}
.bubble::first-line{font-weight:700}
.focuspoint{pointer-events:none}
.finding{margin-top:auto;padding-top:16px}
.finding p{border-top:1px solid var(--line);padding-top:14px;margin:0;color:#d0dedd;line-height:1.55;font-size:14px}
.finding strong{color:var(--aqua);font-weight:600}
.finding small{display:block;color:#a8b9b9;margin-top:5px;font-size:12px}
#cutoff{font-size:12px;padding:6px 9px}
.nightline{margin:16px 0 0;color:#bfcfce;font-size:12px;gap:5px 16px;min-height:24px}
.nightline b{color:#fff;font-weight:550}
.nightline button{border:none;background:none;color:var(--mint);cursor:pointer;padding:3px 0;font-size:12px}
.nightline a{color:var(--mint);text-decoration:underline;text-underline-offset:3px}
#explore a:hover,.nightline button:hover{color:white}
.exfoot{display:flex;justify-content:space-between;gap:20px;align-items:baseline}
.exfoot a{white-space:nowrap;color:var(--mint);font-size:12px}
details.explainer{max-width:820px}
.explainer summary{cursor:pointer}
@media(max-width:920px){.panels{grid-template-columns:minmax(0,1fr)}}
@media(max-width:600px){.panel{border-radius:12px;padding:15px 12px}.panel h3{font-size:18px}.panels{gap:12px}.plot svg text{font-size:10px}.finding p{font-size:13px}.exkey{font-size:11px;gap:6px 11px}.nightline{gap:5px 12px}.exhead{gap:14px}#range{width:100%}#range button{flex:1;padding:7px 4px}nav div{gap:10px}.exfoot{flex-wrap:wrap}}

#explore [hidden]{display:none}
</style></head><body><main>
<nav><a href="https://ronedawg69.github.io/api-experiment.html"><svg width="28" height="18" fill="none" stroke="#9cf3c4" stroke-width="2" aria-hidden="true"><path d="M0 10h6l4-7 6 13 5-9 3 3h5"/></svg>Cycle Signals</a><div><a href="#explore">Patterns ↓</a><span>Private</span></div></nav>
<header><h1>Sleep calendar</h1><div class="controls"><div class="switch" role="group" aria-label="Calendar style"><button id="tiles" aria-pressed="true">Heatmap</button><button id="bars" aria-pressed="false">Bars</button></div><select id="year" aria-label="Sleep period"></select></div></header>
<p id="stats"></p>
<div id="calendar"></div>
<div class="readout"><div id="detail" aria-live="polite"></div>
<div class="ramp" aria-label="Sleep duration from zero to ten hours"><div id="gradient"><span id="marker" hidden></span></div>
<div class="ramp-labels"><span>0h</span><span>2</span><span>4</span><span>6</span><span>8</span><span>10h+</span></div></div></div>
<footer>
<div class="legend">Highlight<div class="key" id="scale" role="group" aria-label="Highlight sleep duration"></div><span><i class="missing"></i>No record</span></div><span id="bandCount" role="status"></span></footer>
<div id="insights"></div>
<p id="status" role="status">Loading full history…</p><button id="retry" hidden>Retry history</button>
<section id="explore" aria-label="Sleep patterns" hidden>
<div class="exhead"><div><h2>Sleep patterns</h2><p id="period"></p></div>
<div id="range" class="switch" role="group" aria-label="Time period for charts"><button data-days="28">28 days</button><button data-days="90">90 days</button><button data-days="0">Full period</button></div></div>
<div class="nightline" id="night" aria-live="polite"></div>
<div class="panels">
<article class="panel wide" id="trend">
<div class="charthead"><div><div class="kicker">01 &nbsp; / &nbsp; Duration</div><h3>Are you getting more sleep?</h3></div>
<div class="switch mode" role="group" aria-label="Rolling average"><button id="roll7">7 days</button><button id="roll28">28 days</button></div></div>
<p class="sub">Each dot is a night. The line shows your rolling average against an eight-hour goal.</p>
<div id="trendPlot" class="plot"></div>
<div class="exkey" id="trendKey"></div><div class="finding" id="trendNote"></div></article>
<article class="panel" id="weekdist">
<div class="kicker">02 &nbsp; / &nbsp; Weekly rhythm</div><h3>Which mornings stand out?</h3>
<p class="sub">One dot per night, grouped by the day you woke up.</p>
<div id="weekPlot" class="plot"></div>
<div class="exkey" id="weekKey"></div><div class="finding" id="weekNote"></div></article>
<article class="panel" id="scatter">
<div class="kicker">03 &nbsp; / &nbsp; Timing</div><h3>What changes with a later start?</h3>
<p class="sub">Recorded start time across the bottom, hours asleep up the side.</p>
<div id="startPlot" class="plot"></div>
<div class="charthead"><div class="exkey" id="startKey"></div><label class="sub">Split at <select id="cutoff" aria-label="Compare sleep starting before or after"><option value="1320">22:00</option><option value="1380">23:00</option><option value="1440" selected>Midnight</option><option value="1500">01:00</option><option value="1560">02:00</option></select></label></div>
<div class="finding" id="startNote"></div></article>
<article class="panel wide" id="staged">
<div class="charthead"><div><div class="kicker">04 &nbsp; / &nbsp; Sleep stages</div><h3>How did the night break down?</h3></div>
<div class="switch mode" role="group" aria-label="Stage measure"><button id="timeMode">Hours</button><button id="shareMode">Share</button></div></div>
<p class="sub">Tracker estimates for nights with all three stages. Gaps mean no complete breakdown.</p>
<div id="stagePlot" class="plot"></div><div class="exkey" id="stageKey"></div><div class="finding" id="stageNote"></div></article>
</div>
<div class="exfoot"><details class="explainer"><summary>How these charts work</summary><p>Main sessions only, grouped by London wake date. A missing record never counts as zero. Start means the recorded session start, which can differ from when you fell asleep. We group times from noon to the following noon so midnight stays in the middle of a night.</p><p>Rolling averages need at least four recorded nights in seven days or 16 in 28. They can include earlier nights from the selected year. The weekday bands cover the middle half of recorded durations. Stage shares use the sum of reported deep, light and REM minutes, excluding awake time. These estimates can differ slightly from total sleep. Comparisons describe your records and cannot establish cause.</p></details><a href="#calendar">↑ Calendar</a></div>
</section>
<noscript>Enable JavaScript to view your sleep history.</noscript>
<script nonce="${nonce}">
const today = "${today}", dates = new Map(), sessions = new Map();
const $ = id => document.getElementById(id);
const fmt = (date,options) => date.toLocaleDateString("en-GB",{timeZone:"UTC",...options});
const duration = m => Math.floor(m/60)+"h "+String(m%60).padStart(2,"0")+"m";
const mean = vals => vals.length ? duration(Math.round(vals.reduce((a,b)=>a+b,0)/vals.length)) : "—";
const bands=["Under 6h","6–7h","7–8h","8h+"];
const band=m=>m<360?1:m<420?2:m<480?3:4;
// Give the common 5–10 hour range more lightness contrast. Both views and
// the legend use the same scale. Only the length of each bar is linear in minutes.
const colours=["#003b20","#054623","#095128","#0c5c30","#106837","#14763e","#219551","#4bb970","#82d99a","#bdf0c8","#ffffff"];
function tone(minutes){
  const h=Math.max(0,Math.min(10,minutes/60)), i=Math.min(9,Math.floor(h));
  return "color-mix(in oklab, "+colours[i]+" "+(100*(1-h+i))+"%, "+colours[i+1]+")";
}
$("gradient").style.background="linear-gradient(to right in oklab,"+colours.join(",")+")";
function paintBar(el,minutes){
  el.classList.add("bar");
  el.style.setProperty("--fill",Math.min(100,minutes/6)+"%");
  el.style.setProperty("--tone",tone(minutes));
}
function view(bars){
  $("calendar").classList.toggle("bars",bars);
  $("tiles").setAttribute("aria-pressed",String(!bars));
  $("bars").setAttribute("aria-pressed",String(bars));
}
$("tiles").onclick=()=>view(false);
$("bars").onclick=()=>view(true);
let selected=0;
function filterDays(){
  $("calendar").classList.toggle("filtered",!!selected);
  for(const cell of $("calendar").querySelectorAll(".cell")){
    cell.classList.toggle("match",!!selected&&cell.classList.contains("c"+selected));
  }
  const count=$("calendar").querySelectorAll(".match").length;
  $("bandCount").textContent=selected?count+" "+(count===1?"night":"nights")+" · "+bands[selected-1]:"";
  [...$("scale").children].forEach((button,i)=>button.setAttribute("aria-pressed",String(selected===i+1)));
}
bands.forEach((label,i)=>{
  const button=document.createElement("button");
  button.textContent=label;
  button.title="Highlight "+["under 6 hours","6 to under 7 hours","7 to under 8 hours","8 hours or more"][i];
  button.onclick=()=>{selected=selected===i+1?0:i+1;filterDays()};
  $("scale").append(button);
});
const narrow = matchMedia("(max-width:740px)");
const dayMs = 86400000, weekdays = ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"];
let period = "12m", cursor, chosen;
function bounds(today,period) {
  const now=Date.parse(today);
  if(!period.endsWith("m")){
    const year=Number(period);
    return [Date.UTC(year,0,1),Math.min(now,Date.UTC(year,11,31))];
  }
  // Exclude the matching day N months ago, clamped to that month's last day.
  const date=new Date(now), year=date.getUTCFullYear();
  const month=date.getUTCMonth()-parseInt(period,10);
  const previous=Math.min(Date.UTC(year,month,date.getUTCDate()),Date.UTC(year,month+1,0));
  return [previous+dayMs,now];
}
const monthId=t=>new Date(t).getUTCFullYear()*12+new Date(t).getUTCMonth();
const monthStart=id=>Date.UTC(Math.floor(id/12),id%12,1);
const fullDate=t=>fmt(new Date(t),{day:"numeric",month:"short",year:"numeric"});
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
  const m=dates.get(key);
  $("marker").hidden=m==null;
  if(m!=null)$("marker").style.left=Math.min(100,m/6)+"%";
  $("detail").textContent=key?describe(key):"Select a day for details";
  $("calendar").querySelectorAll(".axis-active").forEach(el=>el.classList.remove("axis-active"));
  if(key){
    const chart=$("d"+key)?.parentElement;
    chart?.querySelectorAll(".row"+axis(key)+",.mon"+key.slice(0,7)).forEach(el=>el.classList.add("axis-active"));
  }
}
function draw() {
  const [from,to]=bounds(today,period);
  const firstMonth=monthId(from), limit=monthId(to)+1;
  const values = [], byDay = weekdays.map(()=>[]), byMonth = Array.from({length:limit-firstMonth},()=>[]);
  let last;
  for(const [key,m] of dates) if(key>=iso(from) && key<=iso(to)) {
    values.push(m);byDay[axis(key)].push(m);
    byMonth[monthId(key)-firstMonth].push(m);
    if(!last || key>last)last=key;
  }
  const pct=values.length?Math.round(values.filter(v=>v>=480).length*100/values.length)+"%":"—";
  $("stats").innerHTML=fullDate(from)+" – "+fullDate(to)+" · <b>"+mean(values)+"</b> average &nbsp; · &nbsp; <b>"+values.length+"</b> nights &nbsp; · &nbsp; <b>"+pct+"</b> at 8h+";
  const work=byDay.slice(0,5).flat(), weekend=byDay.slice(5).flat();
  const low=a=>Math.round(100*a.filter(m=>m<360).length/a.length)+"%";
  $("insights").innerHTML=!cursor && work.length>=5 && weekend.length>=5 ?
    "<span><b>Average sleep</b> &nbsp; Weekdays "+mean(work)+" · Weekends "+mean(weekend)+"</span>"+
    "<span><b>Under 6h</b> &nbsp; Weekdays "+low(work)+" · Weekends "+low(weekend)+"</span>" : "";
  const remaining=limit-firstMonth, small=narrow.matches;
  const span=small && remaining>6 ? Math.ceil(remaining/2) : remaining;
  const container=$("calendar");
  container.replaceChildren();
  for(let month=firstMonth;month<limit;month+=span){
    const start=monthStart(month), end=monthStart(Math.min(limit,month+span));
    const origin=start-axis(start)*dayMs, cols=Math.ceil((end-origin)/(7*dayMs));
    const chart=document.createElement("div");
    chart.className="chart";
    chart.style.gridTemplateColumns=(small?"25px":"38px")+" repeat("+cols+",minmax(0,1fr))"+(small?"":" 58px");
    function label(text,col,row,cls=""){
      const item=document.createElement("span");
      item.textContent=text;item.className=cls;
      item.style.gridColumn=col;item.style.gridRow=row;chart.append(item);
      return item;
    }
    weekdays.forEach((d,i)=>{
      label(d,1,i+3,"row"+i+(i>=5?" weekend":""));
      if(!small)label(mean(byDay[i]),cols+2,i+3,"avg row"+i);
    });
    label("Avg",1,2,"month-mean");
    if(!small)label("Avg",cols+2,2,"month-mean avg");
    for(let ms=start;ms<end;ms+=dayMs){
      const key=iso(ms), col=Math.floor((ms-origin)/(7*dayMs))+2;
      if(key.endsWith("-01")){
        const index=monthId(ms)-firstMonth, logged=byMonth[index];
        const name=fmt(new Date(ms),{month:"long"});
        const mark=" mon"+key.slice(0,7);
        label(name.slice(0,3),col,1,"month"+mark);
        const average=cursor?"…":mean(logged);
        const item=label(average,col,2,"month-mean"+mark+(logged.length?"":" empty"));
        item.title=name+" · "+(cursor?"Loading history":logged.length?average+" average across "+logged.length+" recorded "+(logged.length===1?"night":"nights"):"No recorded nights");
        item.setAttribute("aria-label",item.title);
      }
      if(ms<from || ms>to)continue;
      const m=dates.get(key);
      const cell=document.createElement("button");
      cell.className="cell "+(m==null?"missing":"c"+band(m));
      const dateNumber=Number(key.slice(-2));
      if(ms>=start+7*dayMs && dateNumber<=7)cell.classList.add("edge");
      if(ms>start && dateNumber===1 && axis(ms)!==0)cell.classList.add("turn");
      if(m!=null)paintBar(cell,m);
      cell.id="d"+key;cell.style.gridRow=axis(ms)+3;cell.style.gridColumn=col;
      cell.setAttribute("aria-label",describe(key));
      cell.tabIndex=key===(chosen||last||iso(to))?0:-1;
      cell.onpointerenter=()=>highlight(key);
      cell.onfocus=cell.onclick=()=>{
        container.querySelector('[tabindex="0"]')?.setAttribute("tabindex","-1");
        cell.tabIndex=0;chosen=key;highlight(key);pinNight(key);
      };
      cell.onkeydown=e=>{
        const days={ArrowLeft:-7,ArrowRight:7,ArrowUp:-1,ArrowDown:1}[e.key];
        if(days){e.preventDefault();$("d"+iso(ms+dayMs*days))?.focus()}
      };
      chart.append(cell);
    }
    container.append(chart);
  }
  filterDays();
  container.onpointerleave=()=>highlight(chosen||last);
  highlight(chosen||last);
  renderExplorer();
}
function add(packet) {
  cursor=packet.cursor;
  for(const [date,m] of packet.nights) {
    if(!dates.has(date)||m>dates.get(date)){
      dates.set(date,m);
      sessions.set(date,packet.details?.[date]||{});
    }
  }
  const years=[...new Set([today,...dates.keys()].map(d=>d.slice(0,4)))].sort().reverse();
  yearBox.replaceChildren(...[12,6,3].map(n=>new Option("Last "+n+" months",n+"m")),
    ...years.map(y=>new Option(y,y)));
  yearBox.value=period;
  draw();
  $("status").textContent=(cursor?"Loading full history… · ":"")+"London wake dates · Main sleep only · White includes nights over 10h";
}
yearBox.onchange=()=>{period=yearBox.value;chosen=focusDate=null;rangeDays=0;draw()};
narrow.addEventListener("change",draw);
let rangeDays=0, rolling=7, share=false, focusDate=null, subset=[], allRows=[], firstDay, lastDay;
const green="#8de7c0", violet="#beacff", gold="#ffd28a", blue="#82bcff", muted="#839b9f";
const average=a=>a.reduce((x,y)=>x+y,0)/a.length;
const quant=(a,p)=>{const v=[...a].sort((x,y)=>x-y), k=(v.length-1)*p,i=Math.floor(k);return v[i]+(v[Math.ceil(k)]-v[i])*(k-i)};
const median=a=>quant(a,.5), dur=m=>duration(Math.round(m));
const stamp=t=>fmt(new Date(t),{day:"numeric",month:"short"});
const clock=v=>v==null?"—":String(Math.floor(v/60)%24).padStart(2,"0")+":"+String(v%60).padStart(2,"0");
const gap=m=>Math.abs(Math.round(m))<60?Math.abs(Math.round(m))+" min":dur(Math.abs(m));
const ratioText=n=>Math.round(n*100)+"%";
const asPct=(a,p)=>ratioText(a.filter(p).length/a.length);
const nightTimes=r=>r.start==null?"":clock(r.start)+" – "+clock(r.wake);
const nightTitle=r=>weekdays[axis(r.key)]+" "+stamp(r.t)+" · "+duration(r.m);
const seg=(id,on)=>$(id).setAttribute("aria-pressed",String(on));
const note=(id,msg,extra="")=>$(id+"Note").innerHTML="<p>"+msg+(extra?"<small>"+extra+"</small>":"")+"</p>";
const legend=(id,items)=>$(id+"Key").innerHTML=items.map(([c,s,cls])=>'<span><i class="'+(cls||"")+'" style="--c:'+c+'"></i>'+s+'</span>').join("");
const line=(x,y,x2,y2,c="#ffffff18",w=1,dash="")=>'<line x1="'+x+'" y1="'+y+'" x2="'+x2+'" y2="'+y2+'" stroke="'+c+'" stroke-width="'+w+'" stroke-dasharray="'+dash+'" stroke-linecap="round"/>';
const textAt=(x,y,s,a="middle",cls="")=>'<text x="'+x+'" y="'+y+'" text-anchor="'+a+'" class="'+cls+'">'+s+'</text>';
const dot=(x,y,r,c,o=1)=>'<circle cx="'+x+'" cy="'+y+'" r="'+r+'" fill="'+c+'" opacity="'+o+'"/>';
const rect=(x,y,w,h,c)=>'<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+h+'" fill="'+c+'"/>';
const chartState=new Map();
function axes(id,height,left=33,right=15){
  const el=$(id), w=Math.max(200,el.clientWidth), b=height-28, top=14, end=w-right;
  const x=t=>left+(end-left)*((t-firstDay)/dayMs+.5)/((lastDay-firstDay)/dayMs+1);
  const y=(v,max)=>b-(b-top)*v/max;
  return {el,w,h:height,b,top,left,end,x,y,points:[],s:""};
}
function timeAxis(g){
  const n=Math.min(Math.floor((g.end-g.left)/78)+1,Math.round((lastDay-firstDay)/dayMs)+1);
  for(let i=0;i<n;i++){
    const t=firstDay+Math.round((lastDay-firstDay)*i/dayMs/Math.max(1,n-1))*dayMs;
    g.s+=textAt(g.x(t),g.b+20,stamp(t),!i?"start":i===n-1?"end":"middle");
  }
}
function hoursAxis(g,max,step,goal=false){
  for(let i=0;i<=max;i+=step){
    const y=g.y(i,max),target=goal&&i===480;
    g.s+=line(g.left,y,g.end,y,target?gold:"#ffffff18",1,target?"4 5":"")+textAt(g.left-7,y+4,i/60+"h","end");
  }
}
function showReadout(key){
  const r=allRows.find(row=>row.key===key);
  if(!r){$("night").textContent="Hover or tap a point to explore a night across all four charts.";return}
  const parts=[nightTitle(r),nightTimes(r),r.awake!=null?r.awake+" min awake":"",r.stages?"Deep "+dur(r.stages[0])+" · Light "+dur(r.stages[1])+" · REM "+dur(r.stages[2]):""].filter(Boolean);
  $("night").innerHTML="<b>"+parts.shift()+"</b>"+parts.map(s=>"<span>"+s+"</span>").join("")+'<a href="#calendar">View on calendar ↑</a><button id="unpin">Clear</button>';
  $("unpin").onclick=()=>{focusDate=null;showReadout(null);markAll(null)};
}
function markAll(key){
  for(const g of chartState.values()){
    const p=g.points.find(p=>p.r.key===key);
    const mark=g.el.querySelector(".focuspoint");
    if(mark)mark.innerHTML=p?'<circle cx="'+p.x+'" cy="'+p.y+'" r="5.5" fill="#0d1416" stroke="#fff" stroke-width="2"/>'+dot(p.x,p.y,2.4,gold):"";
  }
}
function pinNight(key){
  focusDate=subset.some(r=>r.key===key)?key:null;
  markAll(focusDate);showReadout(focusDate);
}
function mount(g,label,vertical=false){
  const {el,points,w,h}=g;
  chartState.set(el.id,g);
  el.innerHTML='<svg aria-hidden="true" viewBox="0 0 '+w+' '+h+'" height="'+h+'">'+g.s+'<g class="focuspoint"></g></svg><div hidden class="bubble"></div>';
  const tip=el.querySelector(".bubble");
  el.tabIndex=points.length?0:-1;
  el.setAttribute("aria-label",label+". Arrow keys explore dates. Enter selects a night.");
  el.setAttribute("role","group");
  let active=-1;
  function visit(i){
    const p=points[i];if(!p)return;
    active=i;
    tip.textContent=nightTitle(p.r)+"\\n"+p.tip;
    tip.hidden=false;
    tip.style.left=Math.max(0,Math.min(w-tip.offsetWidth,p.x-tip.offsetWidth/2))+"px";
    tip.style.top=(p.y>tip.offsetHeight+14?p.y-tip.offsetHeight-12:p.y+12)+"px";
    el.setAttribute("aria-label",label+". "+tip.textContent);
    markAll(p.r.key);
  }
  function hit(e){
    const box=el.getBoundingClientRect(),mx=e.clientX-box.left,my=e.clientY-box.top;
    let best=Infinity,idx=-1;
    points.forEach((p,i)=>{const d=(p.x-mx)**2+(vertical?0:(p.y-my)**2);if(d<best){best=d;idx=i}});
    return idx;
  }
  function pick(i){
    if(i<0)return;
    visit(i);const key=points[i].r.key;
    chosen=key;highlight(key);pinNight(key);
  }
  function leave(){tip.hidden=true;markAll(focusDate)}
  el.onpointermove=e=>{if(e.pointerType!=="touch")visit(hit(e))};
  el.onpointerleave=el.onblur=leave;
  el.onclick=e=>pick(hit(e));
  el.onkeydown=e=>{
    if(!points.length)return;
    if(e.key==="Escape")return leave();
    if(e.key==="Enter"||e.key===" "){e.preventDefault();pick(active<0?points.length-1:active);return}
    if(!["ArrowLeft","ArrowRight","Home","End"].includes(e.key))return;
    e.preventDefault();
    visit(e.key==="Home"?0:e.key==="End"?points.length-1:active<0?points.length-1:Math.min(points.length-1,Math.max(0,active+(e.key==="ArrowLeft"?-1:1))));
  };
}
function trendChart(){
  const g=axes("trendPlot",232), max=Math.max(600,Math.ceil(Math.max(...subset.map(r=>r.m))/120)*120);
  hoursAxis(g,max,120,true);timeAxis(g);
  const windowAt=t=>allRows.filter(x=>x.t<=t&&x.t>t-rolling*dayMs);
  let path="",pen=false;
  for(let t=firstDay;t<=lastDay;t+=dayMs){
    const group=windowAt(t);
    if(group.length<(rolling===7?4:16)){pen=false;continue}
    path+=(pen?"L":"M")+g.x(t)+" "+g.y(average(group.map(r=>r.m)),max);pen=true;
  }
  for(const r of subset){
    const x=g.x(r.t),y=g.y(r.m,max),week=windowAt(r.t);
    g.s+=dot(x,y,subset.length>100?2.6:3.8,r.m<360?gold:blue,.77);
    g.points.push({x,y,r,tip:nightTimes(r)+(week.length>=(rolling===7?4:16)?"\\n"+rolling+"d average · "+mean(week.map(a=>a.m))+" ("+week.length+" nights)":"")});
  }
  g.s+='<path d="'+path+'" stroke="'+green+'" stroke-width="2.6" stroke-linejoin="round" stroke-linecap="round" fill="none"/>';
  mount(g,"Nightly sleep and rolling average",true);
  legend("trend",[[green,rolling+"-day mean","line"],[blue,"Nightly sleep"],[gold,"Under 6h"],[gold,"8h target","line"]]);
  const recent=subset.filter(r=>r.t>lastDay-14*dayMs),previous=subset.filter(r=>r.t>lastDay-28*dayMs&&r.t<=lastDay-14*dayMs);
  const vals=subset.map(r=>r.m),miss=vals.filter(v=>v<360).length;
  let msg="Median sleep was <strong>"+dur(median(vals))+"</strong> across "+vals.length+" nights.";
  if(recent.length>=7&&previous.length>=7){
    const a=average(recent.map(r=>r.m)),b=average(previous.map(r=>r.m)),d=Math.round(a-b);
    msg="Your latest 14 days averaged <strong>"+dur(a)+"</strong>, "+(d?gap(d)+(d>0?" longer":" shorter")+" per night than":"the same as")+" the previous 14 ("+dur(b)+").";
  }
  note("trend",msg,"Latest two weeks · "+recent.length+"/14 nights logged. Previous two · "+previous.length+"/14. Under 6h across this selection · "+miss+" of "+vals.length+".");
}
function weekdayChart(){
  const g=axes("weekPlot",247,32,60),max=Math.max(600,120*Math.ceil(Math.max(...subset.map(r=>r.m))/120));
  const X=m=>g.left+m/max*(g.end-g.left);
  for(let m=0;m<=max;m+=120){const x=X(m);g.s+=line(x,2,x,g.b,m===480?"#ffd28a90":"#ffffff16",1,"3 4")+textAt(x,g.b+20,m/60+"h")}
  const groups=[];
  weekdays.forEach((w,i)=>{
    const group=subset.filter(r=>r.w===i), a=group.map(r=>r.m),y=(i+.5)*g.b/7;
    g.s+=textAt(0,y+4,w,"start");
    if(!a.length)return;
    const med=median(a);
    if(a.length>=4)g.s+=line(X(quant(a,.25)),y,X(quant(a,.75)),y,"#8de7c043",13);
    group.forEach((r,k)=>{
      const x=X(r.m),dy=y+((k*7)%13-6)*1.45;
      g.s+=dot(x,dy,2.6,r.m<360?gold:green,.72);
      g.points.push({x,y:dy,r,tip:w+" median · "+dur(med)+"\\n"+a.length+" nights logged"});
    });
    g.s+='<rect x="'+(X(med)-4)+'" y="'+(y-4)+'" width="8" height="8" fill="#fff" stroke="#112124" transform="rotate(45 '+X(med)+' '+y+')"/>'+textAt(g.w-1,y+4,dur(med),"end","em");
    if(a.length>=3)groups.push({w,med,n:a.length});
  });
  g.points.sort((a,b)=>a.r.t-b.r.t);
  mount(g,"Sleep by wake day");
  legend("week",[[green,"Night"],[gold,"Under 6h"],["#fff","Median","diamond"],["#487564","Middle 50%","line"]]);
  groups.sort((a,b)=>a.med-b.med);
  const lo=groups[0],hi=groups.at(-1);
  if(groups.length<2||lo.med===hi.med)return note("week","No clear weekday difference in this period.");
  note("week","<strong>"+hi.w+" wake-ups</strong> had the longest median sleep ("+dur(hi.med)+"), "+gap(hi.med-lo.med)+" longer than "+lo.w+" ("+dur(lo.med)+").","Based on "+hi.n+" and "+lo.n+" nights respectively. Only days with at least three records are compared.");
}
function timingChart(){
  const g=axes("startPlot",247,32,17), cut=Number($("cutoff").value);
  const data=subset.filter(r=>r.start!=null),starts=data.map(r=>r.at);
  const min=Math.floor(Math.min(1260,...starts)/60)*60,max=Math.ceil(Math.max(1620,...starts)/60)*60;
  const X=n=>g.left+(n-min)/(max-min)*(g.end-g.left),top=Math.max(600,120*Math.ceil(Math.max(0,...data.map(r=>r.m))/120));
  const split=X(cut);
  g.s+=rect(split,g.top,g.end-split,g.b-g.top,"#beacff09");
  hoursAxis(g,top,120);
  const step=[60,120,180,240,360].find(s=>(max-min)/s<=(g.end-g.left)/48)||360;
  for(let a=Math.ceil(min/step)*step;a<=max;a+=step)g.s+=textAt(X(a),g.b+20,clock(a));
  g.s+=line(split,g.top,split,g.b,"#e5d9ff",1,"4 4");
  data.forEach(r=>{
    const x=X(r.at),y=g.y(r.m,top);
    g.s+=dot(x,y,3.6,r.at<cut?green:violet,.69);
    g.points.push({x,y,r,tip:"Session · "+nightTimes(r)+(r.awake!=null?"\\nAwake · "+r.awake+" min":"")});
  });
  mount(g,"Session start and hours asleep");
  const before=data.filter(r=>r.at<cut),after=data.filter(r=>r.at>=cut);
  legend("start",[[green,"Before ("+before.length+")"],[violet,"Later ("+after.length+")"]]);
  if(Math.min(before.length,after.length)<4)return note("start","Try another split. Each side needs at least four recorded starts.");
  const a=average(before.map(r=>r.m)),b=average(after.map(r=>r.m)),d=Math.round(b-a);
  note("start","Sessions starting at or after "+clock(cut)+" averaged <strong>"+dur(b)+"</strong>"+(d?", "+gap(d)+(d>0?" more":" less")+" than":", similar to")+" earlier starts ("+dur(a)+").","Under six hours · "+asPct(before,r=>r.m<360)+" before, "+asPct(after,r=>r.m<360)+" later. This is an association, not a cause.");
}
function stagesChart(){
  const g=axes("stagePlot",204,39),data=subset.filter(r=>r.stages);
  const names=["Deep","Light","REM"],colours=["#8490fc","#79cfdb","#ffd28a"];
  const sum=r=>r.stages.reduce((a,b)=>a+b,0);
  const max=share?100:Math.max(600,120*Math.ceil(Math.max(0,...data.map(sum))/120));
  if(share){
    for(let i=0;i<=100;i+=25)g.s+=line(g.left,g.y(i,100),g.end,g.y(i,100))+textAt(g.left-5,g.y(i,100)+4,i+"%","end");
  }else hoursAxis(g,max,120);
  timeAxis(g);
  const width=Math.max(.9,Math.min(27,(g.end-g.left)/((lastDay-firstDay)/dayMs+1)*.84));
  for(const r of data){
    const x=g.x(r.t);let base=0;
    r.stages.forEach((m,i)=>{
      const next=base+(share?100*m/sum(r):m);
      g.s+=rect(x-width/2,g.y(next,max),width,g.y(base,max)-g.y(next,max),colours[i]);
      base=next;
    });
    g.points.push({x,y:g.y(base,max),r,tip:names.map((s,i)=>s+" · "+duration(r.stages[i])+" ("+ratioText(r.stages[i]/sum(r))+")").join("\\n")});
  }
  mount(g,"Sleep stage estimates",true);
  legend("stage",names.map((name,i)=>[colours[i],name]));
  if(!data.length)return note("stage","No complete stage estimates for this period.");
  const report=names.map((name,i)=>name+" <strong>"+(share?ratioText(average(data.map(r=>r.stages[i]/sum(r)))):mean(data.map(r=>r.stages[i])))+"</strong>");
  const awake=subset.filter(r=>r.awake!=null).map(r=>r.awake);
  note("stage","Average per night · "+report.join(" &nbsp; / &nbsp; "),"Complete estimates on "+data.length+" of "+subset.length+" nights."+(awake.length?" Median time awake within a session was "+Math.round(median(awake))+" min across "+awake.length+" nights.":""));
}
function renderExplorer(){
  $("explore").hidden=true;
  if(cursor)return;
  const [from,to]=bounds(today,period);
  allRows=[...dates].filter(([k])=>k>=iso(from)&&k<=iso(to)).map(([key,m])=>{
    const info=sessions.get(key)||{};
    return {...info,key,m,w:axis(key),t:Date.parse(key),at:info.start<720?info.start+1440:info.start};
  }).sort((a,b)=>a.t-b.t);
  if(!allRows.length)return;
  $("explore").hidden=false;
  lastDay=to;
  firstDay=rangeDays?Math.max(from,lastDay-(rangeDays-1)*dayMs):from;
  subset=allRows.filter(r=>r.t>=firstDay);
  if(!subset.some(r=>r.key===focusDate))focusDate=null;
  for(const button of $("range").children)button.setAttribute("aria-pressed",String(Number(button.dataset.days)===rangeDays));
  $("period").textContent=fullDate(firstDay)+" – "+fullDate(lastDay)+" · "+subset.length+" logged nights"+(subset.length?" · "+mean(subset.map(r=>r.m))+" average":"");
  document.querySelector(".panels").hidden=!subset.length;
  $("night").hidden=!subset.length;
  if(!subset.length)return;
  seg("roll7",rolling===7);seg("roll28",rolling===28);
  seg("timeMode",!share);seg("shareMode",share);
  trendChart();weekdayChart();timingChart();stagesChart();
  showReadout(focusDate);markAll(focusDate);
}
for(const button of $("range").children)button.onclick=()=>{rangeDays=Number(button.dataset.days);renderExplorer()};
$("roll7").onclick=()=>{rolling=7;renderExplorer()};
$("roll28").onclick=()=>{rolling=28;renderExplorer()};
$("timeMode").onclick=()=>{share=false;renderExplorer()};
$("shareMode").onclick=()=>{share=true;renderExplorer()};
$("cutoff").onchange=()=>{timingChart();markAll(focusDate)};
let resized;
window.addEventListener("resize",()=>{clearTimeout(resized);resized=setTimeout(renderExplorer,120)});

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
      const {nights,details,nextPageToken} = await loadSleep(env,start,end,pageToken);
      const next = nextPageToken ? {start,end,pageToken:nextPageToken} :
        start !== "1900-01-01" ? {start:"1900-01-01",end:start} : null;
      const packet = {nights, details, cursor:next ? await seal(env,next) : null};
      if (more) return reply(JSON.stringify(packet),200,{"Content-Type":"application/json"});
      return reply(showSleep(packet,today,nonce),200,{"Content-Type":"text/html; charset=utf-8"});
    } catch {
      return reply("Google Health sleep is temporarily unavailable. Check the Google consent and retry.", 502);
    }
  }
};
