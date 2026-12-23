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

function civil(key) {
  const [year,month,day]=key.split("-").map(Number);
  return {date:{year,month,day},time:{hours:0,minutes:0,seconds:0}};
}
function dayKey(d) {
  if (!d) return "";
  const k=[d.year,String(d.month).padStart(2,"0"),String(d.day).padStart(2,"0")].join("-");
  return /^\d{4}-\d{2}-\d{2}$/.test(k) && Number.isFinite(Date.parse(k)) && new Date(k).toISOString().startsWith(k) ? k : "";
}
// Only request known summaries. No routes, raw traces or credentials leave the Worker.
const bundles={
  body:["daily-vo2-max","daily-respiratory-rate","daily-oxygen-saturation","daily-sleep-temperature-derivations","weight","run-vo2-max","speed"],
  motion:["active-energy-burned","distance","floors","active-zone-minutes","sedentary-period","time-in-heart-rate-zone"],
  burn:["total-calories","active-minutes","calories-in-heart-rate-zone"],
  clock:["steps","active-energy-burned","distance"],
  beats:["heart-rate"]
};
function setMetric(r,k,v,factor=1){
  if(v!==undefined&&v!==null&&v!==""&&Number.isFinite(Number(v)))r[k]=Math.round(Number(v)*factor*10000)/10000;
}
function metricsFor(key,v){
  const r={},put=(...a)=>setMetric(r,...a);
  const seconds=s=>typeof s==="string"&&s.endsWith("s")?Number(s.slice(0,-1)):null;
  switch(key){
    case "steps":put("steps",v.countSum);break;
    case "heartRate":put("heart",v.beatsPerMinuteAvg);put("high",v.beatsPerMinuteMax);put("low",v.beatsPerMinuteMin);break;
    case "dailyVo2Max":put("vo2",v.vo2Max);if(typeof v.estimated==="boolean")r.estimated=Number(v.estimated);break;
    case "dailyRespiratoryRate":put("resp",v.breathsPerMinute);break;
    case "dailyOxygenSaturation":put("oxy",v.averagePercentage);put("oxyLow",v.lowerBoundPercentage);put("oxyHigh",v.upperBoundPercentage);break;
    case "dailySleepTemperatureDerivations":
      put("temp",v.nightlyTemperatureCelsius);put("base",v.baselineTemperatureCelsius);
      if(r.temp!=null&&r.base!=null)put("change",r.temp-r.base);break;
    case "weight":put("kg",v.weightGramsAvg,.001);break;
    case "runVo2Max":put("run",v.rateAvg);break;
    case "speed":put("speed",v.millimetersPerSecondAvg,.0036);break;
    case "distance":put("km",v.millimetersSum,.000001);break;
    case "floors":put("floors",v.countSum);break;
    case "activeEnergyBurned":put("active",v.kcalSum);break;
    case "totalCalories":put("total",v.kcalSum);break;
    case "sedentaryPeriod":put("still",seconds(v.durationSum),1/60);break;
    case "activeMinutes":{
      const a=v.activeMinutesRollupByActivityLevel||[];
      for(const x of a){
        const level=String(x.activityLevel).split("_").pop();
        if(["LIGHT","MODERATE","VIGOROUS"].includes(level))put(level.toLowerCase(),x.activeMinutesSum);
      }
      if(a.length)put("minutes",a.reduce((s,x)=>s+Number(x.activeMinutesSum||0),0));
      break;
    }
    case "activeZoneMinutes":{
      const a=[v.sumInFatBurnHeartZone,v.sumInCardioHeartZone,v.sumInPeakHeartZone];
      if(a.some(x=>x!=null))put("azm",a.reduce((s,x)=>s+Number(x||0),0));break;
    }
    case "caloriesInHeartRateZone":case "timeInHeartRateZone":{
      const kcal=key.startsWith("calories");
      for(const x of v.caloriesInHeartRateZones||v.timeInHeartRateZones||[]){
        const zone=["FAT_BURN","CARDIO","PEAK","OUT_OF_RANGE"].find(z=>String(x.heartRateZone).endsWith(z));
        if(zone)put((kcal?"cal":"min")+zone,kcal?x.kcal:seconds(x.duration),kcal?1:1/60);
      }break;
    }
  }
  return r;
}
async function getBundle(env,start,end,group){
  const token=await accessToken(env),rows={},missing=[],hourly=group==="clock"||group==="beats";
  const base="https://health.googleapis.com/";
  async function source(type){
    const daily=type.startsWith("daily-"),key=type.replace(/-([a-z0-9])/g,(_,s)=>s.toUpperCase());
    const url=new URL(base+(type==="speed"?"v4beta":"v4")+"/users/me/dataTypes/"+type+"/dataPoints"+(daily?"":hourly?":rollUp":":dailyRollUp"));
    const f=type.replaceAll("-","_")+".date";
    if(daily)url.searchParams.set("filter",f+' >= "'+start+'" AND '+f+' < "'+end+'"');
    const physical=d=>new Date(Date.parse(d)-(clockMinutes(Date.parse(d))===60?3600000:0)).toISOString();
    const body=hourly?{range:{startTime:physical(start),endTime:physical(end)},windowSize:"3600s",pageSize:2500}:{range:{start:civil(start),end:civil(end)},windowSizeDays:1};
    for(let page=0;page<5;page++){
      const res=await fetch(url,{method:daily?"GET":"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:daily?undefined:JSON.stringify(body),redirect:"manual",signal:AbortSignal.timeout(28000)});
      if(!res.ok)throw Error();
      const data=await res.json();
      for(const p of (daily?data.dataPoints:data.rollupDataPoints)||[]){
        const v=p[key];if(!v)continue;
        const t=Date.parse(p.startTime);
        const d=hourly?londonDate.format(t):dayKey(daily?v.date:p.civilStartTime?.date);
        if(d<start||d>=end)continue;
        const obj=metricsFor(key,v);if(!Object.keys(obj).length)continue;
        const row=rows[d]??={};
        if(hourly){
          const slots=row.hours??={},slot=slots[new Date(t).toISOString()]??={hour:Math.floor(clockMinutes(t)/60)};
          Object.assign(slot,obj);
        }else Object.assign(row,obj);
      }
      if(!data.nextPageToken)return;
      if(daily)url.searchParams.set("pageToken",data.nextPageToken);else body.pageToken=data.nextPageToken;
    }
    throw Error();
  }
  const queue=[...bundles[group]];
  async function next(){while(queue.length){const k=queue.shift();try{await source(k)}catch{missing.push(k)}}}
  await Promise.all([next(),next(),next(),next()]);
  return {rows,missing};
}

async function signals(env,start,end) {
  const token=await accessToken(env);
  const rows={}, missing=[];
  async function read(type,key,field,metric) {
    const steps=type==="steps", exercise=type==="exercise";
    const url=new URL("https://health.googleapis.com/v4/users/me/dataTypes/"+type+"/dataPoints"+(steps?":dailyRollUp":exercise?":reconcile":""));
    const payload={range:{start:civil(start),end:civil(end)},windowSizeDays:1,pageSize:90};
    if(!steps){
      const f=exercise?"exercise.interval.civil_start_time":type.replaceAll("-","_")+".date";
      url.searchParams.set("filter", f+' >= "'+start+'" AND '+f+' < "'+end+'"');
      url.searchParams.set("pageSize",exercise?"25":"500");
      url.searchParams.set("fields","nextPageToken,dataPoints("+key+"("+(exercise?"interval(startTime,endTime,civilStartTime),exerciseType":"date,"+field)+"))");
    }
    for(let i=0;i<30;i++){
      const res=await fetch(url,{method:steps?"POST":"GET",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
        body:steps?JSON.stringify(payload):undefined,redirect:"manual",signal:AbortSignal.timeout(12000)});
      if(!res.ok)throw Error();
      const data=await res.json();
      for(const p of (steps?data.rollupDataPoints:data.dataPoints)||[]){
        const v=p[key];
        if(!v)continue;
        const from=Date.parse(v.interval?.startTime),to=Date.parse(v.interval?.endTime);
        const k=exercise?(dayKey(v.interval?.civilStartTime?.date)||(Number.isFinite(from)?londonDate.format(from):"")):dayKey(steps?p.civilStartTime?.date:v.date);
        if(k<start||k>=end)continue;
        if(exercise){
          if(!(to>from))continue;
          const kind=/^[A-Z][A-Z_0-9]{0,70}$/.test(v.exerciseType)?v.exerciseType:"OTHER";
          const list=((rows[k]??={}).workouts??=[]);
          if(list.some(w=>Date.parse(w[2])===from && Date.parse(w[3])===to))continue;
          list.push([kind,Math.round((to-from)/1000),new Date(from).toISOString(),new Date(to).toISOString()]);
        }else{
          const n=Number(v[field]);
          if(v[field]!=null && v[field]!=="" && Number.isFinite(n) && (steps?n>=0:n>0)) (rows[k]??={})[metric]=n;
        }
      }
      if(!data.nextPageToken)return;
      if(steps)payload.pageToken=data.nextPageToken;
      else url.searchParams.set("pageToken",data.nextPageToken);
    }
    throw Error();
  }
  await Promise.all([
    ["steps","steps","countSum","steps"],
    ["daily-resting-heart-rate","dailyRestingHeartRate","beatsPerMinute","pulse"],
    ["daily-heart-rate-variability","dailyHeartRateVariability","averageHeartRateVariabilityMilliseconds","hrv"],
    ["exercise","exercise",null,"workouts"]
  ].map(args=>read(...args).catch(()=>missing.push(args[3]))));
  return {rows,missing};
}

async function accessToken(env) {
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

  return token;
}
async function loadSleep(env,start,end,pageToken,includeWake=false){
  const token=await accessToken(env);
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
        details[date]=sessionDetails(sleep,wakeTime);if(includeWake)details[date].wakeTime=wakeTime;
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
async function seal(env, data, ttl=3600000) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const payload = enc.encode(JSON.stringify({...data, expires: Date.now()+ttl}));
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

function edition(today,sleep=false){
 return `<style>
:root{--ink:#fff5e1;--bike:#42e878;--air:#ffd34e;--rest:#ff6268;--accent:var(--bike);color-scheme:dark}
body:has(#calendar){--accent:var(--rest)}
body[data-edition="weather"]{--accent:var(--air)}
html body,body>main:not(#detail){background:#090909;color:var(--ink);max-width:1510px;margin:auto}
body .press,body .press *{box-sizing:border-box;color:var(--ink);text-decoration:none}
.press{display:flex;align-items:center;justify-content:space-between;gap:1em;padding:16px 0;border-bottom:2px solid;font:bold clamp(14px,1.4vw,21px) Arial,sans-serif}
.press .brand{display:flex;align-items:center;gap:10px;font-size:1.75em;letter-spacing:-.06em;font-weight:1000}
.press svg{width:2em;height:1.1em}
.press div{display:flex;gap:3vw}
.press a{padding:5px 0;border-bottom:3px solid transparent}
.press a:is(:hover,[aria-current]){border-color:var(--accent)}
.press time,.print small,.folio{font:600 clamp(11px,1vw,15px) monospace;letter-spacing:.11em;text-transform:uppercase}
.folio{margin:18px 0;color:var(--accent)}
.print{position:relative;display:grid;grid-template-columns:45% 55%;align-items:center;isolation:isolate;padding:1vw 0 3vw;border-bottom:1px solid var(--ink);overflow:hidden}
.print[hidden]{display:none}
.print b,.print h2{display:block;width:156%;transform:scaleX(.63);transform-origin:left;font:1000 clamp(56px,12vw,176px)/1 Arial,sans-serif;letter-spacing:-.075em;white-space:nowrap;margin:0;color:var(--ink)}
.print h2{font-size:clamp(34px,5vw,76px);letter-spacing:-.04em;font-style:italic;color:var(--accent)}
.print svg{width:100%;display:block}
.print .moon{position:absolute;right:4%;top:-16%;width:30%;aspect-ratio:1;border-radius:50%;background:radial-gradient(var(--rest) 1.6px,transparent 2px) 0 0/5px 5px;mask-image:radial-gradient(circle at 30% 32%,transparent 42%,black 64%);z-index:-1}
#nightArt{align-self:end;margin-top:12vw;background:linear-gradient(transparent,#090909 50%)}
#cover{padding-bottom:5vw}
#cover .track{position:absolute;inset:auto 0 0;width:100%;z-index:-1}
#cover .dial{width:80%;margin:auto}
#strips{display:grid;grid-template-columns:repeat(3,1fr);gap:3vw;margin:22px 0;font:600 13px monospace;text-transform:uppercase}
#strips svg{width:100%;height:65px}
#strips:empty{display:none}
body nav>a:first-child{display:none}body nav{position:relative;top:auto}
body nav,body .subnav,body footer,body .switch,body #stats>div,body #prediction,body aside,body .panel,body .duo>div{background:#090909!important;color:var(--ink)!important;border-radius:0!important;border-color:#514f48!important}
body h1,body h2,body h3,body strong,body label,body nav a,body small,body p,body summary,body footer a,body #stats,body #stats b,body #readout{color:var(--ink)!important}
body h1,body h2,body h3{font-family:Arial,sans-serif!important;font-weight:900!important;letter-spacing:-.045em}
body button:not(.cell),body input,body select,body .switch button{border-radius:1px!important;background:#161616!important;color:var(--ink)!important;border-color:#555!important;accent-color:var(--accent)}
body button[aria-pressed=true],body .switch button[aria-pressed=true],body button:not(.cell):hover{background:var(--accent)!important;color:#090909!important}
body .street .tiles{filter:grayscale(1) invert(1) brightness(1.7);opacity:1}
body .street{background:#111}
body #prediction strong{color:var(--accent)!important}
body .credit,body .credit a,body .notice,body .scale{background:#111!important;color:white!important}
body:after{content:"";display:block;height:12px;background:linear-gradient(var(--bike) 25%,transparent 25% 37%,var(--air) 37% 62%,transparent 62% 75%,var(--rest) 75%);margin:24px auto}
@media(prefers-reduced-motion:no-preference){.track path{animation:sweep .85s ease-out}@keyframes sweep{from{stroke-dasharray:0 2000}to{stroke-dasharray:2000 2000}}}
@media(max-width:780px){.press{flex-wrap:wrap}.press div{order:3;justify-content:space-between;width:100%}.press .brand{font-size:20px}.print{grid-template-columns:1fr}.print b{font-size:21vw}.print .moon{top:0;width:40%}#nightArt{margin-top:5vw}#cover .dial{width:60%;margin-left:31%}#strips{font-size:10px}.print #windArt{width:85%;margin:auto}.press time{font-size:10px}}

body #overture h1,body header h1,body .panel h3,body .exhead h2,body .download h3,body #insights b,body #sleep h1,body #scores strong,body #stats b:first-child,body #calendar .chart,body #calendar .chart span,body #stats,body #scoreLabel,body .explain,body .controls,body .finding strong{color:var(--ink)!important}
body .press svg,body .print svg,body #strips svg{background:none;border-radius:0}
body #calendar .bar{background:var(--tone)!important}
body #calendar.bars .bar,body #calendar .future{background:#21191a!important}
body #calendar .missing,body .missing{background:repeating-linear-gradient(45deg,#161616,#161616 3px,#444 3px,#444 4px)!important}
body #calendar .cell{border-color:#090909!important}
body #calendar .cell.chosen,body #calendar .cell:hover{outline:2px solid ivory}
body #calendar button[data-slice]{background:none!important;color:var(--ink)!important}
body #scores article,body #scores article *,body #calendar,body #summary,body .panel,body .finding,body .nightline,body .readout,body #insights,body #insights *,body .readings th,body .readings td,body .exkey,body .labelChoice,body #progress,body #msg,body #detail,body #bandCount,body #status,body details{background-color:#090909!important;color:var(--ink)!important}
body .plot svg text,body .plot svg .em{fill:var(--ink)!important}
body .plot svg,body .plot,body .chartTag rect{background:#090909!important;fill:#151515!important}
body .print b{font-family:Impact,'Arial Black',Arial,sans-serif}
body #detail:not([hidden]){margin:22px 0}
body #views button{padding:9px}
body #strips[hidden],body #detail[hidden]{display:none!important}
</style>
<div class="press" role="navigation" aria-label="Cycle Signals">
<a class="brand" href="/routes#overview"><svg viewBox="0 0 86 44" aria-hidden="true"><path d="M37 9a17 17 0 1 0 0 26" stroke="currentColor" stroke-width="10" fill="none"/><path stroke="#42e878" stroke-width="5" d="M20 15H86"/><path stroke="#ffd34e" stroke-width="5" d="M18 22H83"/><path stroke="#ff6268" stroke-width="5" d="M16 29H80"/></svg>Cycle Signals</a>
<div><a href="/routes#overview">Overview</a><a href="/routes#ride">Rides</a><a href="/" ${sleep?'aria-current="page"':''}>Sleep</a><a href="/routes#plan">Weather</a></div>
<time>${new Date(today).toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric',timeZone:'UTC'})}</time></div>`;
}

function showSleep(packet,today,nonce) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#10121c"><title>Sleep · Cycle Signals</title>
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
.controls{gap:5px}.switch button,select{font-size:12px;padding:5px 8px}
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
#signals{margin:38px 0 22px;scroll-margin-top:18px}#signals .kicker{margin-bottom:8px}
.download{padding:20px 0 10px;border-top:1px solid var(--line);display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap}
.download h3{margin:0;font-size:18px}.download button{font:inherit;font-size:13px;font-weight:600;background:var(--mint,#b0f4cd);color:#10221c;padding:10px 14px;border-radius:9px;border:1px solid #9ce5c1;cursor:pointer}
.download #gymFile{color:#beeed9;background:transparent}.download button:disabled{opacity:.45;cursor:wait}
#signals select{max-width:100%}#signals .plot svg{overflow:visible}
@media(max-width:600px){nav{flex-wrap:wrap;height:auto;gap:8px}#spanDays{width:100%}#spanDays button{flex:1}.download button{padding:9px 10px}}
:root{color-scheme:light;--mint:#6c129d;--muted:#645369;--line:#62285f30;--aqua:#951467;--sky:#5712b4;--lilac:#bf197c;--sun:#d74a24}
body{position:relative;isolation:isolate;color:#201329;background:linear-gradient(108deg,#f9edf9,#fff6f5 56%,#fbedf4);font-family:"Avenir Next",Avenir,system-ui,sans-serif}
body:before{content:"";position:absolute;inset:0;pointer-events:none;z-index:-1;background-image:url("data:image/svg+xml,%3Csvg viewBox='0 0 160 160' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='x'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.78' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Cpath fill='%23000' filter='url(%23x)' opacity='.19' d='M0 0h160v160H0z'/%3E%3C/svg%3E");background-size:150px;opacity:.33}
.art{position:absolute;top:0;left:0;width:100%;height:1000px;overflow:hidden;pointer-events:none;z-index:-1}
#silk{height:100%;width:100%}
main{max-width:1240px;padding-bottom:70px}
nav{height:57px;font-weight:600}nav div{gap:22px}nav div a{color:#422245}nav a:hover,#explore a:hover,.nightline button:hover{color:#ac1175}
#overture{text-align:center;max-width:1030px;margin:auto;padding:26px 0 30px}
.eyebrow,.kicker{color:#941667;font-weight:700;font-size:10px;letter-spacing:.17em;text-transform:uppercase}
#overture h1{color:#1a0c1a;font:bold clamp(41px,6.3vw,81px)/1.06 Georgia,"Times New Roman",serif;letter-spacing:-.055em}
#lead{font-size:14px;margin:12px 0 20px}.caption{font-size:12px;color:#5f4964;margin-top:14px}
#instrument{display:inline-flex;flex-wrap:wrap;justify-content:center}
#fanPlot{margin-top:14px;text-align:left;min-height:150px}
#overture .bubble,.bubble{color:#29162e;background:#fffbfc;box-shadow:0 5px 22px #61165525;border:1px solid var(--line)}
.switch,select,#retry,.key button,.download #gymFile{border:1px solid #72427748;background:#fff9fc9c;color:#4a2a52;border-radius:20px}
.switch button{border-radius:18px;font-weight:550;color:#552558}
.switch [aria-pressed=true],.download button,#beats{background:#51128d;color:white;border-radius:22px;border:0}
#beats{padding:9px 14px;cursor:pointer}#beats:disabled{opacity:.6}
select{padding:8px 12px;max-width:100%;font-size:13px}
#stats b,#insights b,.nightline b,.chart .weekend,.finding p{color:#291b2e}
#calendar.bars .cell.bar{background:#f3deef}
.cell.edge,.cell.turn{border-color:#fff5fa}.cell:hover,.cell:focus-visible,.cell.chosen{outline-color:#e95232}
.missing{background:repeating-linear-gradient(135deg,#fbf4fa,#fbf4fa 3px,#ebdcea 3px,#ebdcea 4px)}.future{background:#f3e8f0}
.avg,.chart .axis-active,.month-mean.empty{color:#764c74}
#period,.sub,.exkey,.explainer,.finding small,.nightline,.caption{color:#634b63}
.plot svg text{fill:#67516b}.plot svg .em{fill:#29132b}
.panel{background:transparent;border:0;border-top:1px solid var(--line);padding:24px 0 15px;border-radius:0}
.panels{gap:22px 38px}.finding p{border:0;border-left:2px solid #c83487;padding:1px 0 1px 14px}
.panel h3,.download h3{font:bold clamp(23px,2.25vw,30px)/1.15 Georgia,serif;letter-spacing:-.035em}
header h1,.exhead h2{font:bold clamp(33px,4.1vw,52px)/1.12 Georgia,serif;letter-spacing:-.052em}
header,#signals,#studio,#explore{border-top:1px solid #58204748;padding-top:34px;scroll-margin-top:10px}
#studio{margin-top:48px}.download{margin-top:25px}.download button{background:#521599;color:#fff}
#clockPlot{display:block}#clockPlot canvas{width:100%;display:block}
#clockPlot:focus-visible{outline:2px solid #730096}
#heroDate{font-size:12px;text-align:center;min-height:1.5em;color:#661585}
[hidden]{display:none!important}
@media(max-width:700px){.art{height:880px}nav{height:auto;padding:12px 0;justify-content:center;flex-direction:column;gap:7px}nav div{gap:13px;font-size:11px}
main{padding-inline:15px}#overture{padding:10px 0 18px}#lead{font-size:12px}
#instrument button{padding:6px 7px;font-size:11px}#instrument{gap:0}
.panels{gap:15px}.panel{padding:20px 0 8px}#studioRange{width:100%}#studioRange button{flex:1}
#fanPlot{min-height:0}.download .inline{gap:5px}.switch{max-width:100%;flex-wrap:wrap}}
body{background:#faf8f6;color:#24242b}body:before{display:none}.art{height:800px;opacity:.68;background:linear-gradient(#f7eff9,#faf8f6)}
:root{--mint:#542f91;--aqua:#492084;--muted:#595561;--line:#ded9d6}
nav{position:sticky;top:0;z-index:12;background:#faf8f6f7;min-height:64px;height:auto;flex-wrap:wrap;padding:9px 0;gap:8px}
nav div{gap:12px}nav a[aria-current]{border-bottom:2px solid currentColor;font-weight:750}
html{scroll-padding-top:90px}#range{gap:0}#range button{padding:6px 10px}nav #year{padding:6px 9px}
#scores{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px}
#scores article{background:#fff;border:1px solid #dedad6;border-top:3px solid currentColor;border-radius:8px;padding:16px;display:flex;flex-direction:column}
#scores strong,#stats b:first-child{font:700 clamp(25px,3vw,39px)/1.2 Georgia,serif;margin:7px 0;color:inherit}
#scores span,#scores b{font-size:13px}#scores small,#scoreLabel,.explain,details{color:#595561;font-size:12px}
#scores .sleep,#sleep h1,#explore>div:first-child h2,.panel h3{color:#522986}
#scores .steps,#signals h2,#signalGrid .panel:first-child h3,#studio .panel:first-child h3,#clockSection h3{color:#993a10}
#scores .pulse,#signalGrid .panel:nth-child(n+2) h3,#studio .panel:nth-child(3) h3{color:#00625c}
#scores .vo2,#studio h2,#studio .panel:nth-child(2) h3,#relations h3{color:#264756}
.kicker{display:none}#scores b{font-weight:600}#eventForm,#eventList{display:flex;flex-wrap:wrap;align-items:center;gap:7px;margin:10px 0}
#eventForm button,#eventList button,#dateMark{font:inherit;padding:7px 12px;border:1px solid #a6a0a8;color:#38333e;background:white;border-radius:18px}
details summary{cursor:pointer;font-size:12px;font-weight:600}.finding p{border-color:currentColor;color:#312e36}.finding strong{color:inherit}.finding details{margin-top:6px}.finding small{font-size:12px}
.plot svg text,.plot svg .em{direction:ltr;unicode-bidi:isolate;font-family:Arial,Helvetica,sans-serif;fill:#494452}
.plot svg line[stroke="#56244929"]{stroke:#d8d3d3;stroke-width:.65}
.cell.chosen,.cell:focus-visible,.cell:hover{outline-color:#252a28}.chart .axis-active{color:#252a28}#marker{background:#252a28}
.cell.bar{box-shadow:inset 0 0 0 1px #807287}.missing{background:repeating-linear-gradient(125deg,#efeeef,#efeeef 3px,#aaa7ab 3px,#aaa7ab 4px)}
#calendar.bars .cell.bar,.future{background:#efedf0}
#signals,#studio,#explore{margin-top:54px;padding-top:42px}.panels{row-gap:36px}
.panel{padding:31px 0 14px}.plot{margin:19px 0 9px}#pulseHeadline,#hrvHeadline{font-size:32px}
#clockPlot{margin:12px 0}.exkey i{outline:1px solid #686471}.exkey i.line{outline:0}
@media(max-width:850px){nav{justify-content:center;flex-direction:row;gap:8px 16px}nav span,nav>a{display:none}nav div{font-size:12px;gap:12px}#scores{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}#scores article{padding:11px}html{scroll-padding-top:116px}#range{width:auto}#scores span{font-size:12px}#eventForm{font-size:11px}}
@media print{nav{position:static}.plot svg text{direction:ltr;unicode-bidi:isolate;font-family:Arial,sans-serif}.panel{break-inside:avoid}.bubble{display:none}}

#summary{margin:22px 0 55px}#summary details{margin-top:14px}#eventForm button,#eventList button{cursor:pointer}.plot svg path[stroke-width="2.4"]{stroke-width:3.2}.sub,#period{color:#58525c}nav #range{display:flex}#signalGrid .panel:nth-child(4) h3{color:#522986}#overture #lead{color:#494452}

:root{--line:#dadfd9;--mint:#202522;--muted:#58615d;--aqua:#282d2b}
body,nav{background:#fafaf8;color:#191f1d;font-family:system-ui,sans-serif}
nav{min-height:76px}nav a,nav span,nav a:hover,nav div a,nav a:visited,.chart .axis-active,.avg,.nightline a,.nightline button,.nightline b,#stats b,#insights b,.chart .weekend,.chart .month-mean,#detail{color:#242927!important}
#overture{margin:0;padding:46px 0 0;text-align:left;max-width:none}
#overture h1,header h1,.exhead h2,.panel h3,.download h3{color:#191f1d!important;font-family:Georgia,serif;letter-spacing:-.03em;font-weight:400}
#overture h1{font-size:clamp(38px,5vw,57px);margin:0}
#sleep h1,.exhead h2{font-size:clamp(28px,3.4vw,41px)}
#sleep h1{max-width:76%}#sleep{align-items:center}
header,#signals,#studio,#explore,.download{border-color:var(--line)}
#scoreLabel{margin:12px 0 26px;font-size:15px}
#scores{background:white;border:1px solid var(--line);border-radius:16px;padding:24px 0;gap:0}
#scores article{border:none;border-radius:0;background:none;color:#191f1d!important;padding:0 clamp(12px,1.5vw,26px);position:relative}
#scores article+article{border-left:1px solid var(--line)}
#scores strong,#stats b:first-child{font:600 clamp(22px,2.36vw,35px)/1.4 system-ui;letter-spacing:-.04em;margin:10px 0}
#scores span{font-weight:500;font-size:14px}#scores small{margin-top:4px}#scores svg{width:31%;position:absolute;right:7%;top:34%}
#syncLine,#period,.sub,.exkey,.explainer,.finding small,.nightline,.caption,#scoreLabel,#scores small,#scores span,details,#status{color:#58615d;font-size:14px;letter-spacing:normal;text-transform:none}
#summary{margin:0 0 42px}#summary details{margin:0}#summary summary{font-size:14px}
.summaryfoot{margin-top:14px;display:flex;flex-wrap:wrap;gap:12px;justify-content:space-between;align-items:baseline}
.switch,select,.key button,#retry,.download #gymFile,#eventForm button,#eventList button,#dateMark{color:#242927;background:#fff;border:1px solid var(--line)}
.switch button,#range button{color:#393f3c;white-space:nowrap;font-weight:500}
.switch [aria-pressed=true],#range [aria-pressed=true],.download button,#beats,.key button[aria-pressed=true]{background:#242927;color:white;text-decoration:none}
#calendar .cell.bar{box-shadow:none}.cell.edge,.cell.turn{border-color:#fafaf8}.cell.chosen,.cell:focus-visible,.cell:hover,#clockPlot:focus-visible{outline-color:#191919}
.future{background:transparent}.missing{background:linear-gradient(135deg,#eee 46%,#a7aba9 47% 53%,#eee 54%)}
#marker{background:#191919}.bubble{background:white;box-shadow:none;color:#1e2320}.finding p{border:none;padding:0;font-size:15px}
.plot svg text,.plot svg .em{fill:#454b49;font-size:12px}.panel h3{font-size:clamp(23px,2.3vw,32px)}.exkey i{outline:none}
@media(max-width:1000px){#scores svg{width:24%;right:5%}#scores span{font-size:12px}}
@media(max-width:850px){#scores{padding:0}#scores article{padding:16px}#scores article:nth-child(3){border-left:0}#scores article:nth-child(n+3){border-top:1px solid var(--line)}#scores svg{width:29%;top:38%}#sleep h1{max-width:100%}#overture{padding:25px 0 0}#range button{padding:6px 7px;flex:auto}nav{min-height:82px}nav div{gap:10px}#scores strong{font-size:22px}#scoreLabel,.sub,#syncLine,#period,.exkey,.finding p{font-size:13px}.plot svg text{font-size:10px}}
@media(max-width:480px){#scores article{padding:13px 10px}#scores svg{width:26%}#scores strong{font-size:20px}#scores small{font-size:11px}#scores span{font-size:12px}#scores b{font-size:12px}nav div{font-size:11px;gap:9px}nav div:first-of-type{width:100%;justify-content:space-between;gap:4px}#range button{font-size:11px}nav select{font-size:11px}.summaryfoot{gap:4px}}


body,nav{background:white;color:#111827}
#overture h1,header h1,.exhead h2,.panel h3,.download h3,#scores article,#stats b,#insights b,nav a,#detail{color:#111827!important}
:root{--line:#E5E7EB;--muted:#4b5563}
#calendar button[data-slice]{border:0;background:none;color:#374151;padding:0;font:inherit;text-align:left;cursor:pointer;white-space:nowrap;min-width:0;overflow:visible;z-index:1}
#calendar button.avg{text-align:right}
#calendar button.month-mean{font-weight:600;font-size:clamp(10px,1.05vw,12px);padding-bottom:5px}
#calendar button.sliceOn,#calendar button[data-slice]:hover{color:#111827!important;text-decoration:underline;text-underline-offset:3px;font-weight:700}
#calendar .cell{transition:opacity .09s}
#calendar.filtered .cell:not(.match){opacity:.15!important}
#calendar.bars .cell.bar{background:#f3f4f6}
#calendar .cell.edge,#calendar .cell.turn{border-color:white}
#calendar .cell.c2,#calendar .cell.c3{box-shadow:inset 0 0 0 1px #424c58aa}
#calendar .cell.chosen{outline:2px solid #111827}
#scale{flex-wrap:wrap;gap:6px}#scale button{padding:6px 9px;cursor:pointer;font-size:13px}
#scale i{width:13px;height:13px;border-radius:3px;box-shadow:inset 0 0 0 1px #37415166}
#scale button.sliceOn{border-color:#111827}
.readout{flex-wrap:wrap;gap:10px}#detail{min-height:22px}#bandCount{font-size:12px}
#movePlot rect,#fuelPlot rect,#clockPlot rect{fill-opacity:.87}
.plot rect:is(.hot,:hover){fill-opacity:1!important}
#stagePlot rect{stroke:#312e81;stroke-width:.7}
.plot svg .mainTrace{stroke-width:2.5px}
.plot svg .tintTrace{stroke-width:11px;opacity:.17;pointer-events:none}
@media(max-width:740px){#calendar button.month-mean{font-size:10px}#scale button{font-size:11px;padding:5px}#scale{gap:4px}#detail{font-size:12px}}
 
.labelChoice{display:flex;justify-content:flex-end;align-items:center;gap:7px;font-size:12px;color:#4b5563;margin-top:9px}
.labelChoice select{font-size:12px;padding:5px 10px;cursor:pointer}
.labelChoice+.plot{margin-top:9px}
.readings{max-height:245px;overflow:auto;border:1px solid #e5e7eb;border-radius:9px;margin:10px 0 12px}
.readings table{border-collapse:collapse;width:100%;font:13px/1.5 system-ui;font-variant-numeric:tabular-nums}
.readings th,.readings td{padding:7px 12px;text-align:left;white-space:pre-line;border-bottom:1px solid #e5e7eb}
.readings th{background:#f3f4f6;position:sticky;top:0}
.readings td:first-child,#stagePlotData td{white-space:nowrap}
.exkey i.square{border-radius:1px}.chartTag{pointer-events:none}.chartTag rect{rx:4;fill-opacity:.96!important;stroke:#d1d5db;stroke-width:.65}
#stagePlot rect{stroke:#fff;stroke-width:.7}
#stagePlot text{pointer-events:none}
nav>div{flex-wrap:wrap;justify-content:center}.csTabs{display:flex;justify-content:center;gap:3px;align-items:center;width:max-content;max-width:100%;margin:16px auto 8px;padding:4px;border:1px solid #d8dedf;background:#f4f6f6;border-radius:32px}.csTabs a{display:block;text-decoration:none;font:600 clamp(12px,1.35vw,15px)/1.4 system-ui;padding:10px clamp(10px,2vw,24px);border-radius:30px;color:#273133!important}.csTabs a[aria-current]{background:#142327;color:white!important}</style></head><body><main>
${edition(today,true)}<nav><a href="https://ronedawg69.github.io/api-experiment.html"><svg width="28" height="18" fill="none" stroke="#242927" stroke-width="2" aria-hidden="true"><path d="M0 10h6l4-7 6 13 5-9 3 3h5"/></svg>Cycle Signals</a><div><a href="#overture">Overview</a><a href="#sleep">Sleep</a><a href="#signals">Activity</a><a href="#studio">Analysis</a><a href="#relations">Correlations</a><a href="#exports">CSV ↓</a></div><div id="range" class="switch" role="group" aria-label="Time period for charts"><button data-days="28">28 days</button><button data-days="90">90 days</button><button data-days="0">Full year</button></div><select id="year" aria-label="Calendar year"></select></nav>
<div class="folio">03 / Sleep</div><div class="print"><div><h2>Night rhythm.</h2><b id="lastSleep">—</b><small id="wakeLabel">Latest recorded sleep</small></div><div class="moon"></div><div id="nightArt"></div></div>
<section id="overture"><h1>Your fortnight</h1>

</section>
<div id="summary"><p id="scoreLabel"></p><div id="scores"></div><div class="summaryfoot"><span id="syncLine" role="status">Loading Google Health records…</span><div class="switch" role="group" aria-label="Graph detail"><button id="simple" aria-pressed="true">Summary</button><button id="detailed" aria-pressed="false">Daily detail</button></div><details><summary>Mark a date</summary><form id="eventForm"><input type="date" id="dateMark" required aria-label="Event date"><select id="eventName" aria-label="Event type"><option>Holiday</option><option>Travel</option><option>Illness</option><option>Training</option></select><button>Add marker</button></form><div id="eventList"></div>Markers appear on time series until you reload this tab.</details></div></div>
<header id="sleep"><h1 id="sleepTitle">Sleep calendar</h1><div class="controls"><div class="switch" role="group" aria-label="Calendar style"><button id="tiles" aria-pressed="true">Heatmap</button><button id="bars" aria-pressed="false">Bars</button></div></div></header>
<p id="stats"></p><p class="sub">Rows and months show means by London wake date. Saturday and Sunday usually cover Friday and Saturday nights.</p>
<div id="calendar"></div>
<div class="readout"><div id="detail" aria-live="polite"></div>
<div class="key" id="scale" role="group" aria-label="Highlight sleep duration"></div></div>
<footer><span id="bandCount" role="status"></span></footer>

<div id="insights"></div>
<p id="status" role="status">Loading full history…</p><button id="retry" hidden>Retry history</button>
<section id="explore" aria-label="Sleep patterns" hidden>
<div class="exhead"><div><h2>Sleep patterns</h2><p id="period"></p></div>
</div>
<div class="nightline" id="night" aria-live="polite"></div>
<div class="panels">
<article class="panel wide" id="trend">
<div class="charthead"><div><div class="kicker">01 &nbsp; / &nbsp; Duration</div><h3 id="trendTitle">Are you getting more sleep?</h3></div>
<div id="rollSwitch" class="switch mode" role="group" aria-label="Rolling average"><button id="roll7">7 days</button><button id="roll28">28 days</button></div></div>
<p id="trendDescription" class="sub">Each dot is a night. The line shows your rolling average against an eight-hour goal.</p>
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
<p id="stageDescription" class="sub">Tracker estimates for nights with all three stages. Gaps mean no complete breakdown.</p>
<div id="stagePlot" class="plot"></div><div class="exkey" id="stageKey"></div><p id="stageRead" class="sub"></p><div class="finding" id="stageNote"></div></article>
</div>
<section id="signals">
<div class="exhead"><div><h2>Movement &amp; heart</h2><p id="activityPeriod" class="sub"></p><p class="sub" id="signalStatus" role="status">Waiting for sleep history…</p></div>
</div>
<div class="panels" id="signalGrid" hidden>
<article class="panel wide"><div class="charthead"><div><div class="kicker">05 &nbsp; / &nbsp; Activity</div><h3 id="moveTitle">How active were your days?</h3></div>
<div class="switch" role="group" aria-label="Activity measure"><button id="walk">Steps</button><button id="train">Workouts</button></div></div>
<div><select id="sport" aria-label="Workout type" hidden></select></div><p class="sub" id="moveSub"></p><div id="movePlot" class="plot"></div><div class="exkey" id="moveKey"></div><div class="finding" id="moveNote"></div></article>
<article class="panel"><div class="kicker">06 &nbsp; / &nbsp; Resting heart rate</div><h3 id="pulseHeadline"></h3><p class="sub">Beats per minute · Shaded band shows your middle 50%</p><div id="pulsePlot" class="plot"></div><div class="exkey" id="pulseKey"></div><div class="finding" id="pulseNote"></div></article><article class="panel"><div class="kicker">07 &nbsp; / &nbsp; Heart rate variability</div><h3 id="hrvHeadline"></h3><p class="sub">Average HRV in milliseconds · Shaded band shows your middle 50%</p><div id="hrvPlot" class="plot"></div><div class="exkey" id="hrvKey"></div><div class="finding" id="hrvNote"></div></article>
<article class="panel wide"><div class="charthead"><div><div class="kicker">08 &nbsp; / &nbsp; Matched days</div><h3>What changes with more sleep?</h3></div>
<select id="compare" aria-label="Compare sleep with"><option value="steps">Previous day’s steps</option><option value="pulse">Resting heart rate</option><option value="hrv">Heart rate variability</option><option value="workouts">Previous day’s workouts</option></select></div>
<p class="sub" id="pairSub"></p><div id="pairPlot" class="plot"></div><div class="exkey" id="pairKey"></div><div class="finding" id="pairNote"></div></article></div>
<section id="studio">
<div class="exhead"><div><h2>Patterns in motion</h2><p class="sub" id="spanText"></p></div>
</div>
<div class="panels">
<article class="panel wide"><div class="charthead"><div><div class="kicker">09 &nbsp; / &nbsp; Energy</div><h3>How much energy does each kind of day take?</h3></div><select id="fuel" aria-label="Calories displayed"><option value="total">Total calories</option><option value="active">Active calories</option></select></div>
<p class="sub">Median daily kcal. Total kcal includes resting energy. Mixed days count under each sport.</p>
<div id="fuelPlot" class="plot"></div><div class="finding" id="fuelNote"></div></article>
<article class="panel wide"><div class="kicker">10 &nbsp; / &nbsp; Cardiovascular fitness</div><h3>Fitness and resting pulse</h3><p class="sub">Daily estimates above, resting heart rate below. Lines follow seven-day medians. Select a date to compare readings.</p>
<div id="fitPlot" class="plot"></div><div class="exkey" id="fitKey"></div><div class="finding" id="fitNote"></div></article>
<article class="panel wide"><div class="kicker">11 &nbsp; / &nbsp; Recovery</div><h3>Which readings moved together?</h3><p class="sub">Each row uses its own quartiles. Grey gaps indicate missing data. Sparse oxygen readings are grey.</p>
<div id="recoverPlot" class="plot"></div><div id="recoverKey" class="exkey"></div><div class="finding" id="recoverNote"></div></article>
<article class="panel wide" id="clockSection"><div class="charthead"><div><div class="kicker">12 &nbsp; / &nbsp; Time of day</div><h3>Your 24-hour clock</h3></div>
<div class="inline"><select id="clockMode" aria-label="Hourly measure"><option value="steps">Steps</option><option value="active">Active calories</option><option value="km">Distance</option><option value="heart">Heart rate</option></select><button id="beats" disabled>Load heart rate</button></div></div>
<p id="clockDescription" class="sub">London time across the top. Each row is one date. Tap or use the arrow keys to inspect an hour.</p>
<div class="plot" id="clockPlot" tabindex="0" role="group" aria-label="Hourly heatmap"></div><div class="exkey" id="clockKey"></div><div id="clockRead" class="sub" aria-live="polite"></div><div class="finding" id="clockNote"></div></article>
<article class="panel wide" id="relations"><div class="kicker">13 &nbsp; / &nbsp; Correlation explorer</div><h3>How do two measures relate?</h3>
<div class="inline" style="margin:16px 0 5px"><select id="varX" aria-label="Horizontal axis"></select><select id="lag" aria-label="Time between measures"><option value="0">Same date</option><option value="1" selected>1 day later</option><option value="2">2 days later</option><option value="3">3 days later</option><option value="7">7 days later</option></select><select id="varY" aria-label="Vertical axis"></select></div>
<p id="formula" class="sub"></p><div class="plot" id="corrPlot"></div><div id="corrKey" class="exkey"></div><div id="corrNote" class="finding"></div></article>
</div></section>
<div class="download" id="exports"><div><h3>Take your data with you</h3><p class="sub" id="fileInfo">CSV downloads unlock when the full history has loaded.</p></div><div class="inline"><button id="dailyFile" disabled>↓ Daily CSV</button><button id="gymFile" disabled>↓ Workouts CSV</button><button id="hoursFile" disabled>↓ Hourly CSV</button><button id="retryHealth" hidden>Retry</button></div></div>
<p class="sub">Daily CSV includes all dashboard dates, even those outside the chart filters. Blank means missing. Today may be incomplete. Downloads contain private health data.</p><p class="sub" id="hourHint">Hourly CSV includes steps, distance and active calories. Use Load heart rate above to add hourly pulse.</p>
</section>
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
const theme={
 calendar:["#ff6268","#ff9f45","#ffd34e","#42e878"],
 sleep:["#ff6268","#ffd34e","#65bcff","#42e878","#c69aff"],
 movement:["#e75062","#ff764c","#ffac46","#ffdb53","#bedf58","#73e675","#20dca3"],
 heart:["#e75062","#ff764c","#ffac46","#ffdb53","#bedf58","#73e675","#20dca3"],
 fitness:["#50dfca","#65bcff","#c69aff","#f792da"],
 text:"#fff5e1",grid:"#444444",gap:"#222222",neutral:"#bcbcb9",contrast:"#ff6268",stages:["#aa8aff","#59c8ff","#ffd34e"]
};
const tone=minutes=>theme.calendar[band(minutes)-1];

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
let locked=null,latest=null;
const same=(a,b)=>!!a&&!!b&&a.type===b.type&&a.value===b.value;
function filterDays(q=locked){
 const container=$("calendar"),values=[];
 let count=0;
 container.classList.toggle("filtered",!!q);
 for(const el of container.querySelectorAll("button.cell")){
  const k=el.id.slice(1),v=dates.get(k);
  const match=!!q&&(q.type==="month"?Number(k.slice(5,7))===q.value:q.type==="weekday"?axis(k)===q.value:q.type==="date"?k===q.value:(v==null?0:band(v))===q.value);
  el.classList.toggle("match",match);
  if(match){count++;if(v!=null)values.push(v)}
 }
 for(const el of document.querySelectorAll("[data-slice]")){
  el.classList.toggle("sliceOn",same(el.sliceKey,q));
  el.setAttribute("aria-pressed",String(same(el.sliceKey,locked)));
 }
 highlight(q?(q.type==="date"?q.value:null):(chosen||latest));
 if(q&&q.type!=="date"){
  $("detail").textContent=q.title+" · "+(values.length?mean(values)+" average · "+values.length+" nights · "+Math.round(100*values.filter(v=>v>=480).length/values.length)+"% at 8h+":count+" dates · No record");
 }
 $("bandCount").textContent=locked?"Selection locked · Tap again or press Esc to clear":"";
}
function connect(el,type,value,title){
 const q={type,value,title};el.sliceKey=q;
 if(type!=="date"){
  el.dataset.slice=type;
  el.setAttribute("aria-label",title+" · Highlight "+(type==="weekday"?"weekday":type));
  el.onfocus=()=>{if(!locked)filterDays(q)};
  el.onblur=()=>filterDays();
 }
 el.onpointerenter=e=>{if(e.pointerType!=="touch"&&!locked)filterDays(q)};
 el.onpointerleave=()=>filterDays();
 el.onclick=()=>{
  locked=same(locked,q)?null:q;
  if(type==="date"){
   chosen=locked?value:null;
   pinNight(chosen);
  }
  filterDays();
 };
 return el;
}
document.addEventListener("keydown",e=>{
 if(e.key==="Escape"&&locked){locked=null;chosen=null;pinNight(null);filterDays()}
});
[...bands,"No record"].forEach((label,i)=>{
 const el=connect(document.createElement("button"),"duration",i===4?0:i+1,label);
 const chip=document.createElement("i");
 if(i===4)chip.className="missing";else chip.style.background=theme.calendar[i];
 el.append(chip,document.createTextNode(label));$("scale").append(el);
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
  const m=dates.get(key);
  $("detail").textContent=key?describe(key):"Select a day for details";
  $("calendar").querySelectorAll(".axis-active").forEach(el=>el.classList.remove("axis-active"));
  if(key){
    const chart=$("d"+key)?.parentElement;
    chart?.querySelectorAll(".row"+axis(key)+",.mon"+Number(key.slice(5,7))).forEach(el=>el.classList.add("axis-active"));
  }
}
function draw() {
 const [since,until]=limits(); if(chosen&&(Date.parse(chosen)<since||Date.parse(chosen)>until))chosen=null;
  const values = [], byDay = weekdays.map(()=>[]), byMonth = Array.from({length:12},()=>[]);
  let last;
  for(const [key,m] of dates) if(Number(key.slice(0,4))===year&&Date.parse(key)>=since&&Date.parse(key)<=until) {
    values.push(m);byDay[axis(key)].push(m);
    byMonth[Number(key.slice(5,7))-1].push(m);
    if(!last || key>last)last=key;
  }
  const pct=values.length?Math.round(values.filter(v=>v>=480).length*100/values.length)+"%":"—";
  $("stats").innerHTML="<b>"+mean(values)+"</b> average &nbsp; · &nbsp; <b>"+values.length+"</b> nights &nbsp; · &nbsp; <b>"+pct+"</b> at 8h+";
  const work=byDay.slice(0,5).flat(), weekend=byDay.slice(5).flat();
  const low=a=>Math.round(100*a.filter(m=>m<360).length/a.length)+"%";
  $("insights").innerHTML=!cursor && work.length>=5 && weekend.length>=5 ?
    "<span><b>Average sleep</b> &nbsp; Weekdays "+mean(work)+" · Weekends "+mean(weekend)+"</span>"+
    "<span><b>Under 6h</b> &nbsp; Weekdays "+low(work)+" · Weekends "+low(weekend)+"</span>" : "";
  // Skip only empty leading months. Keep gaps within the history visible.
  const firstMonth=Math.max(new Date(since).getUTCMonth(),byMonth.findIndex(nights=>nights.length>0));
  const remaining=Math.max(1,new Date(until).getUTCMonth()+1-firstMonth), small=narrow.matches;
  const span=small && remaining>6 ? Math.ceil(remaining/2) : remaining;
  const container=$("calendar");
  container.replaceChildren();
  for(let month=firstMonth;month<firstMonth+remaining;month+=span){
    const start=Date.UTC(year,month,1), end=Date.UTC(year,Math.min(firstMonth+remaining,month+span),1);
    const origin=start-axis(start)*dayMs, cols=Math.ceil((end-origin)/(7*dayMs));
    const chart=document.createElement("div");
    chart.className="chart";
    chart.style.gridTemplateColumns=(small?"25px":"38px")+" repeat("+cols+",minmax(0,1fr))"+(small?"":" 58px");
    function label(text,col,row,cls=""){
      const item=document.createElement(cls.includes("row")||cls.includes(" mon")?"button":"span");
      item.textContent=text;item.className=cls;
      item.style.gridColumn=col;item.style.gridRow=row;chart.append(item);
      return item;
    }
    weekdays.forEach((d,i)=>{
      connect(label(d,1,i+3,"row"+i+(i>=5?" weekend":"")),"weekday",i,d);
      if(!small)connect(label(mean(byDay[i]),cols+2,i+3,"avg row"+i),"weekday",i,d);
    });
    label("Avg",1,2,"month-mean");
    if(!small)label("Avg",cols+2,2,"month-mean avg");
    for(let ms=start;ms<end;ms+=dayMs){
      const key=iso(ms), col=Math.floor((ms-origin)/(7*dayMs))+2;
      if(key.endsWith("-01")){
        const index=Number(key.slice(5,7))-1, logged=byMonth[index];
        const name=fmt(new Date(ms),{month:"long"});
        const mark=" mon"+(index+1);
        connect(label(name.slice(0,3),col,1,"month"+mark),"month",index+1,name);
        const average=cursor?"…":mean(logged);
        const item=label(average,col,2,"month-mean"+mark+(logged.length?"":" empty"));
        item.title=name+" · "+(cursor?"Loading history":logged.length?average+" average across "+logged.length+" recorded "+(logged.length===1?"night":"nights"):"No recorded nights");
        connect(item,"month",index+1,name);item.setAttribute("aria-label",item.title);item.removeAttribute("title");
      }
      const future=ms<since||ms>until, m=dates.get(key);
      const cell=document.createElement(future?"span":"button");
      cell.className="cell "+(future?"future":m==null?"missing":"c"+band(m));
      const dateNumber=Number(key.slice(-2));
      if(ms>=start+7*dayMs && dateNumber<=7)cell.classList.add("edge");
      if(ms>start && dateNumber===1 && axis(ms)!==0)cell.classList.add("turn");
      if(!future && m!=null)paintBar(cell,m);
      cell.id="d"+key;cell.style.gridRow=axis(ms)+3;cell.style.gridColumn=col;
      if(!future){
        cell.setAttribute("aria-label",describe(key));
        cell.tabIndex=key===(chosen||last||today)?0:-1;
        connect(cell,"date",key,describe(key));
        cell.onfocus=()=>{
          container.querySelector('.cell[tabindex="0"]')?.setAttribute("tabindex","-1");
          cell.tabIndex=0;if(!locked)highlight(key);
        };
        cell.onkeydown=e=>{
          const days={ArrowLeft:-7,ArrowRight:7,ArrowUp:-1,ArrowDown:1}[e.key];
          if(days){locked=null;filterDays();e.preventDefault();$("d"+iso(ms+dayMs*days))?.focus()}
        };
      }
      chart.append(cell);
    }
    container.append(chart);
  }
  latest=last;filterDays();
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
  const latest=[...dates.keys()].sort().at(-1);
  if(latest){
    $("lastSleep").textContent=duration(dates.get(latest));
    $("wakeLabel").textContent="Latest sleep · "+latest;
    const stages=sessions.get(latest)?.stages;
    if(stages?.length===3){
      const total=stages.reduce((a,b)=>a+b,0);
      $("nightArt").innerHTML=stages.map((m,i)=>'<div style="background:linear-gradient(to right,'+theme.stages[i]+' '+100*m/total+'%,#171111 0);margin:5px 0;padding:8px"><small style="background:#090909;color:#fff5e1;padding:3px 6px">'+["Deep","Light","REM"][i]+' · '+duration(m)+'</small></div>').join("");
    }
  }
  const years=[...new Set([today,...dates.keys()].map(d=>d.slice(0,4)))].sort().reverse();
  yearBox.replaceChildren(...years.map(y=>new Option(y,y)));
  yearBox.value=String(year);
  draw();
  $("status").textContent=(cursor?"Loading full history… · ":"")+"London wake dates · Main sleep only · Completed days";
}
yearBox.onchange=()=>{locked=null;year=Number(yearBox.value);chosen=null;rangeDays=0;draw()};
narrow.addEventListener("change",draw);
let rangeDays=0, rolling=7, share=false, focusDate=null, subset=[], allRows=[], firstDay, lastDay;
const green=theme.sleep[3],violet=theme.sleep[4],gold=theme.sleep[1],blue=theme.sleep[2],muted=theme.neutral;
const average=a=>a.reduce((x,y)=>x+y,0)/a.length;
const quant=(a,p)=>{const v=[...a].sort((x,y)=>x-y), k=(v.length-1)*p,i=Math.floor(k);return v[i]+(v[Math.ceil(k)]-v[i])*(k-i)};
const median=a=>quant(a,.5), dur=m=>duration(Math.round(m));
const stamp=t=>fmt(new Date(t),{day:"numeric",month:"short"});
const clock=v=>v==null?"—":String(Math.floor(v/60)%24).padStart(2,"0")+":"+String(v%60).padStart(2,"0");
const gap=m=>Math.abs(Math.round(m))<60?Math.abs(Math.round(m))+" min":dur(Math.abs(m));
const ratioText=n=>Math.round(n*100)+"%";
const asPct=(a,p)=>ratioText(a.filter(p).length/a.length);
const nightTimes=r=>r.start==null?"":clock(r.start)+" – "+clock(r.wake);
const nightTitle=r=>weekdays[axis(r.key)]+" "+stamp(r.t)+(r.m==null?"":" · "+duration(r.m));
const seg=(id,on)=>$(id).setAttribute("aria-pressed",String(on));
const note=(id,msg,extra="")=>$(id+"Note").innerHTML="<p>"+msg+"</p>"+(extra?"<details><summary>About this comparison</summary><small>"+extra+"</small></details>":"");
const legend=(id,items)=>$(id+"Key").innerHTML=items.map(([c,s,cls])=>'<span><i class="'+(cls||"")+'" style="--c:'+c+'"></i>'+s+'</span>').join("");
const line=(x,y,x2,y2,c="#41434a",w=1,dash="")=>'<line x1="'+x+'" y1="'+y+'" x2="'+x2+'" y2="'+y2+'" stroke="'+c+'" stroke-width="'+w+'" stroke-dasharray="'+dash+'" stroke-linecap="round"/>';
const textAt=(x,y,s,a="middle",cls="")=>'<text x="'+x+'" y="'+y+'" text-anchor="'+a+'" class="'+cls+'">'+s+'</text>';
const dot=(x,y,r,c,o=1)=>'<circle cx="'+x+'" cy="'+y+'" r="'+r+'" fill="'+c+'" opacity="'+o+'"/>';
const rect=(x,y,w,h,c)=>'<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+h+'" fill="'+c+'"/>';
const chartState=new Map();
const labelModes=new Map();
const labelMode=id=>labelModes.get(id)||"auto";
const showLabels=id=>labelMode(id)!=="off";
const square=(x,y,r)=>rect(x-r,y-r,2*r,2*r,theme.contrast);
function labelTools(el,title){
 const id=el.id;
 let control=$(id+"Labels");
 if(!control){
  const bar=document.createElement("label");
  bar.className="labelChoice";bar.append("Labels");
  control=document.createElement("select");control.id=id+"Labels";
  control.add(new Option("Off","off"));control.add(new Option("Key values","auto"));control.add(new Option("All values","all"));
  control.value=labelMode(id);
  control.onchange=()=>{labelModes.set(id,control.value);renderExplorer()};
  bar.append(control);el.before(bar);
  const box=document.createElement("div");box.id=id+"Data";box.className="readings";box.hidden=true;el.after(box);
 }
 control.disabled=false;control.setAttribute("aria-label",title+" labels");
 const box=$(id+"Data");box.hidden=true;box.replaceChildren();
 return box;
}
function listValues(box,headers,rows){
 const table=document.createElement("table");
 const row=(values,parent,tag)=>{
  const tr=parent.insertRow();
  for(const v of values){const cell=document.createElement(tag);cell.textContent=v;tr.append(cell)}
 };
 row(headers,table.createTHead(),"th");const body=table.createTBody();
 for(const values of rows)row(values,body,"td");
 box.append(table);box.hidden=false;box.tabIndex=0;
}
function stageValues(p,percent=share){
 const sum=p.reduce((a,b)=>a+b,0);
 const exact=percent?p.map(v=>100*v/sum):p,whole=exact.map(Math.floor);
 const order=[0,1,2].sort((i,j)=>(exact[j]-whole[j])-(exact[i]-whole[i]));
 const left=(percent?100:Math.round(sum))-whole.reduce((a,b)=>a+b,0);
 for(let j=0;j<left;j++)whole[order[j]]++;
 return [dur(sum),...p.map((v,i)=>percent?whole[i]+"%":dur(whole[i]))];
}
function stageRead(p){
 const el=$("stageRead");
 if(!showLabels("stagePlot")||!p){el.hidden=true;return}
 const [total,deep,light,rem]=stageValues(p.parts);
 el.hidden=false;el.textContent=(p.group||stamp(p.r.t))+" · Total "+total+" · Deep "+deep+" · Light "+light+" · REM "+rem;
}
function stageLabels(g,x,w,p,hi){
 if(!showLabels("stagePlot"))return;
 const values=stageValues(p),sum=p.reduce((a,b)=>a+b,0);
 const write=(v,y,c)=>labelAt(x,y+4,v,c,w<36?10:12,"middle",700);
 if(w>=28)g.s+=write(w>=48?values[0]:values[0].replace(" ","").slice(0,-1),g.y(share?100:sum,hi)-13,ink);
 let base=0;
 p.forEach((v,j)=>{
  const next=base+(share?100*v/sum:v),a=g.y(base,hi),b=g.y(next,hi);
  const short=share?values[j+1]:values[j+1].replace("h ",":").slice(0,-1);
  if(a-b>=17&&w>=27)g.s+=write(w>=58?values[j+1]:short,(a+b)/2,j===1?ink:"#fff");
  base=next;
 });
}
function decorate(g,title){
 const id=g.el.id,box=labelTools(g.el,title),pts=g.points;
 if(id==="stagePlot")stageRead(pts.at(-1));
 if(!showLabels(id)||!pts.length)return;
 if(labelMode(id)==="all"){
  if(id==="stagePlot"){
   listValues(box,[detailed?"Night":"Monthly mean","Total","Deep","Light","REM"],pts.map(p=>[p.group||stamp(p.r.t),...stageValues(p.parts)]));
  }else{
   const rows=pts.map(p=>[p.group||stamp(p.r.t),(!p.group&&p.r.m!=null&&["trendPlot","weekPlot","startPlot","pairPlot"].includes(id)?dur(p.r.m)+" · ":"")+p.tip]);
   listValues(box,["Period",title],id==="fitPlot"?rows.filter((r,i)=>!i||r[0]!==rows[i-1][0]):rows);
  }
 }
 if(["stagePlot","weekPlot","fuelPlot","recoverPlot"].includes(id))return;
 const used=[];
 const put=(x,y,v)=>{
  const half=3.55*v.length+5;
  x=Math.max(g.left+half,Math.min(g.end-half,x));y=Math.max(10,Math.min(g.b-9,y));
  if(used.some(q=>Math.abs(q.x-x)<half+q.half+4&&Math.abs(q.y-y)<21))return;
  used.push({x,y,half});
  g.s+='<g class="chartTag">'+rect(x-half,y-9,half*2,18,"#fff")+labelAt(x,y+4,v,ink,11,"middle",650)+'</g>';
 };
 if(id==="startPlot"){
  for(const early of [true,false]){
   const group=pts.filter(p=>(p.r.at<+$("cutoff").value)===early);
   if(group.length)put(early?g.left+40:g.end-40,11,(early?"Before ":"Later ")+mean(group.map(p=>p.r.m)));
  }
  return;
 }
 if(id==="pairPlot"){
  for(const short of [true,false]){
   const group=pts.filter(p=>(p.r.m<480)===short);
   if(group.length)put(short?g.left+50:g.end-50,11,(short?"<8h ":"8h+ ")+pretty(median(group.map(p=>p.r.v)),$("compare").value));
  }
  return;
 }
 for(const set of id==="fitPlot"?[pts.filter(p=>p.series==="vo2"),pts.filter(p=>p.series==="pulse")]:[pts]){
  if(!set.length)continue;
  const sorted=[...set].sort((a,b)=>a.y-b.y);
  const selected=new Set([sorted[0],sorted.at(-1),set.at(-1)]);
  if(labelMode(id)==="all")for(const p of set)selected.add(p);
  for(const p of selected){
   const v=p.valueLabel||(p.group?p.tip.split(" · ")[0]:id==="trendPlot"?dur(p.r.m):id==="corrPlot"?stamp(p.r.t):compact(p.r.v));
   put(p.x,p.y<30?p.y+15:p.y-15,v);
  }
 }
}

function axes(id,height,left=33,right=15){
  const el=$(id), w=Math.max(200,el.clientWidth), b=height-28, top=id==="stagePlot"?28:14, end=w-right;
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
    g.s+=line(g.left,y,g.end,y,target?neutral:"#41434a",1,target?"4 5":"")+textAt(g.left-7,y+4,i/60+"h","end");
  }
}
function showReadout(key){
  const r=allRows.find(row=>row.key===key)||(health.has(key)?{key,t:Date.parse(key)}:null);
  if(!r){$("night").textContent="Hover or tap a point to explore a night across the charts.";return}
  const parts=[nightTitle(r),nightTimes(r),...["steps","pulse","hrv","workouts"].map(k=>measure(key,k)!=null?pretty(measure(key,k),k):""),r.awake!=null?r.awake+" min awake":"",r.stages?"Deep "+dur(r.stages[0])+" · Light "+dur(r.stages[1])+" · REM "+dur(r.stages[2]):""].filter(Boolean);
  $("night").innerHTML="<b>"+parts.shift()+"</b>"+parts.map(s=>"<span>"+s+"</span>").join("")+'<a href="#calendar">View on calendar ↑</a><button id="unpin">Clear</button>';
  $("unpin").onclick=()=>{focusDate=null;showReadout(null);markAll(null)};
}
function markAll(key){
  for(const g of chartState.values()){
    const p=g.points.find(p=>!p.group&&p.r.key===key);
    if(g.el.id==="stagePlot"&&detailed)stageRead(p||g.points.at(-1));
    const mark=g.el.querySelector(".focuspoint");
    if(mark)mark.innerHTML=p?'<circle cx="'+p.x+'" cy="'+p.y+'" r="5.5" fill="#0d1416" stroke="#fff" stroke-width="2"/>'+dot(p.x,p.y,2.4,markColour):"";
  }
}
function pinNight(key){
  focusDate=health.has(key)||subset.some(r=>r.key===key)?key:null;
  markAll(focusDate);showReadout(focusDate);
}
function mount(g,label,vertical=false){
  eventLines(g);decorate(g,label);
  const {el,points,w,h}=g;
  chartState.set(el.id,g);
  el.innerHTML='<svg aria-hidden="true" viewBox="0 0 '+w+' '+h+'" height="'+h+'">'+g.s+'<g class="focuspoint"></g></svg><div hidden class="bubble"></div>';
  for(const path of el.querySelectorAll('svg path[fill="none"]')){
    const tint=path.cloneNode(false);tint.classList.add("tintTrace");path.before(tint);path.classList.add("mainTrace");
  }
  const bars=el.querySelectorAll("svg > rect");
  const tip=el.querySelector(".bubble");
  el.tabIndex=points.length?0:-1;
  el.setAttribute("aria-label",label+(points[0]?.group?". Arrow keys explore groups.":". Arrow keys explore dates. Enter selects a night."));
  el.setAttribute("role","group");
  let active=-1;
  function visit(i){
    const p=points[i];if(!p)return;
    if(bars.length===points.length){bars[active]?.classList.remove("hot");bars[i]?.classList.add("hot")}
    active=i;
    if(el.id==="stagePlot")stageRead(p);
    tip.textContent=(p.group||nightTitle(p.r))+"\\n"+p.tip;
    tip.hidden=false;
    tip.style.left=Math.max(0,Math.min(w-tip.offsetWidth,p.x-tip.offsetWidth/2))+"px";
    tip.style.top=(p.y>tip.offsetHeight+14?p.y-tip.offsetHeight-12:p.y+12)+"px";
    el.setAttribute("aria-label",label+". "+tip.textContent);
    if(!p.group)markAll(p.r.key);
  }
  function hit(e){
    const box=el.getBoundingClientRect(),mx=e.clientX-box.left,my=e.clientY-box.top;
    let best=Infinity,idx=-1;
    points.forEach((p,i)=>{const d=(p.x-mx)**2+(vertical?0:(p.y-my)**2);if(d<best){best=d;idx=i}});
    return idx;
  }
  function pick(i){
    if(i<0)return;
    visit(i);if(points[i].group)return;const key=points[i].r.key;
    locked=null;chosen=key;filterDays();pinNight(key);
  }
  function leave(){bars[active]?.classList.remove("hot");tip.hidden=true;markAll(focusDate)}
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
    g.s+=dot(x,y,subset.length>100?2.6:3.8,r.m<360?theme.contrast:blue,.77);
    g.points.push({x,y,r,tip:nightTimes(r)+(week.length>=(rolling===7?4:16)?"\\n"+rolling+"d average · "+mean(week.map(a=>a.m))+" ("+week.length+" nights)":"")});
  }
  g.s+='<path d="'+path+'" stroke="'+green+'" stroke-width="3.3" stroke-linejoin="round" stroke-linecap="round" fill="none"/>';
  mount(g,"Nightly sleep and rolling average",true);
  legend("trend",[[green,rolling+"-day mean","line"],[blue,"Nightly sleep"],[theme.contrast,"Under 6h"],[neutral,"8h target","line"]]);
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
  for(let m=0;m<=max;m+=120){const x=X(m);g.s+=line(x,2,x,g.b,m===480?"#69716d":"#41434a",1,"3 4")+textAt(x,g.b+20,m/60+"h")}
  const groups=[];
  weekdays.forEach((w,i)=>{
    const group=subset.filter(r=>r.w===i), a=group.map(r=>r.m),y=(i+.5)*g.b/7;
    g.s+=textAt(0,y+4,w,"start");
    if(!a.length)return;
    const med=median(a);
    if(a.length>=4)g.s+=line(X(quant(a,.25)),y,X(quant(a,.75)),y,"#74717d41",13);
    group.forEach((r,k)=>{
      const x=X(r.m),dy=y+((k*7)%13-6)*1.45;
      g.s+=r.m<360?square(x,dy,3.2):dot(x,dy,3,green,.74);
      g.points.push({x,y:dy,r,tip:w+" median · "+dur(med)+"\\n"+a.length+" nights logged"});
    });
    g.s+='<rect x="'+(X(med)-4)+'" y="'+(y-4)+'" width="8" height="8" fill="#ffd34e" stroke="#fff" stroke-width="1.5" transform="rotate(45 '+X(med)+' '+y+')"/>'+(showLabels("weekPlot")?textAt(g.w-1,y+4,dur(med),"end","em"):"");
    if(a.length>=3)groups.push({w,med,n:a.length});
  });
  g.points.sort((a,b)=>a.r.t-b.r.t);
  mount(g,"Sleep by wake day");
  legend("week",[[green,"6h or more"],[theme.contrast,"Under 6h","square"],["#ffd34e","Median","diamond"],["#74717d","Middle 50%","line"]]);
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
  g.s+=rect(split,g.top,g.end-split,g.b-g.top,"#261719");
  hoursAxis(g,top,120);
  const step=[60,120,180,240,360].find(s=>(max-min)/s<=(g.end-g.left)/48)||360;
  for(let a=Math.ceil(min/step)*step;a<=max;a+=step)g.s+=textAt(X(a),g.b+20,clock(a));
  g.s+=line(split,g.top,split,g.b,"#6B7280",1.5,"4 4");
  data.forEach(r=>{
    const x=X(r.at),y=g.y(r.m,top);
    g.s+=r.at<cut?dot(x,y,3.6,blue,.78):square(x,y,3.2);
    g.points.push({x,y,r,tip:"Session · "+nightTimes(r)+(r.awake!=null?"\\nAwake · "+r.awake+" min":"")});
  });
  mount(g,"Session start and hours asleep");
  const before=data.filter(r=>r.at<cut),after=data.filter(r=>r.at>=cut);
  legend("start",[[blue,"Before ("+before.length+")"],[theme.contrast,"Later ("+after.length+")","square"]]);
  if(Math.min(before.length,after.length)<4)return note("start","Try another split. Each side needs at least four recorded starts.");
  const a=average(before.map(r=>r.m)),b=average(after.map(r=>r.m)),d=Math.round(b-a);
  note("start","Sessions starting at or after "+clock(cut)+" averaged <strong>"+dur(b)+"</strong>"+(d?", "+gap(d)+(d>0?" more":" less")+" than":", similar to")+" earlier starts ("+dur(a)+").","Under six hours · "+asPct(before,r=>r.m<360)+" before, "+asPct(after,r=>r.m<360)+" later. This is an association, not a cause.");
}
function stagesChart(){
  const g=axes("stagePlot",288,39),data=subset.filter(r=>r.stages&&r.stages.some(Boolean));
  const names=["Deep","Light","REM"],colours=theme.stages;
  const sum=r=>r.stages.reduce((a,b)=>a+b,0);
  const max=share?100:Math.max(600,120*Math.ceil(Math.max(0,...data.map(sum))/120));
  if(share){
    for(let i=0;i<=100;i+=25)g.s+=line(g.left,g.y(i,100),g.end,g.y(i,100))+textAt(g.left-5,g.y(i,100)+4,i+"%","end");
  }else hoursAxis(g,max,120);
  timeAxis(g);
  const width=Math.max(.9,Math.min(82,(g.end-g.left)/((lastDay-firstDay)/dayMs+1)*.84));
  for(const r of data){
    const x=g.x(r.t);let base=0;
    r.stages.forEach((m,i)=>{
      const next=base+(share?100*m/sum(r):m);
      g.s+=rect(x-width/2,g.y(next,max),width,g.y(base,max)-g.y(next,max),colours[i]);
      base=next;
    });
    stageLabels(g,x,width,r.stages,max);
    g.points.push({x,y:g.y(base,max),r,parts:r.stages,tip:"Total · "+dur(sum(r))+"\\n"+names.map((s,i)=>s+" · "+duration(r.stages[i])+" ("+stageValues(r.stages,true)[i+1]+")").join("\\n")});
  }
  mount(g,"Sleep stage estimates",true);
  legend("stage",names.map((name,i)=>[colours[i],name]));
  if(!data.length)return note("stage","No complete stage estimates for this period.");
  const report=names.map((name,i)=>name+" <strong>"+(share?ratioText(average(data.map(r=>r.stages[i]/sum(r)))):mean(data.map(r=>r.stages[i])))+"</strong>");
  const awake=subset.filter(r=>r.awake!=null).map(r=>r.awake);
  note("stage","Average per night · "+report.join(" &nbsp; / &nbsp; "),"Complete estimates on "+data.length+" of "+subset.length+" nights."+(awake.length?" Median time awake within a session was "+Math.round(median(awake))+" min across "+awake.length+" nights.":""));
}
function renderExplorer(){
  if(cursor){$("explore").hidden=true;return} headlines();activeNav();
  seg("simple",!detailed);seg("detailed",detailed);
  $("rollSwitch").hidden=!detailed;
  $("trendDescription").textContent=detailed?"Nightly sleep and rolling mean · Dashed line at 8h":"Weekly mean sleep · Dashed line at 8h";
  $("stageDescription").textContent=detailed?"Nightly estimates for complete records.":"Monthly averages from nights with all three stages.";
  $("clockDescription").textContent=detailed?"One row per date · London time":"Mean by hour of the day · London time";
  if(!share&&showLabels("stagePlot")&&innerWidth<740)$("stageDescription").textContent+=" Times shown as h:mm.";
  allRows=[...dates].filter(([k])=>Number(k.slice(0,4))===year).map(([key,m])=>{
    const info=sessions.get(key)||{};
    return {...info,key,m,w:axis(key),t:Date.parse(key),at:info.start<720?info.start+1440:info.start};
  }).sort((a,b)=>a.t-b.t);
  [firstDay,lastDay]=limits();
  $("explore").hidden=false;


  subset=allRows.filter(r=>r.t>=firstDay&&r.t<=lastDay);
  if(!subset.some(r=>r.key===focusDate)&&!(health.has(focusDate)&&Date.parse(focusDate)>=firstDay&&Date.parse(focusDate)<=lastDay))focusDate=null;
  const reached=subset.filter(r=>r.m>=480).length;
  $("sleepTitle").textContent=subset.length?"You reached 8 hours on "+Math.round(100*reached/subset.length)+"% of nights.":"Sleep calendar";
  for(const button of $("range").children)button.setAttribute("aria-pressed",String(Number(button.dataset.days)===rangeDays));
  $("period").textContent=rangeLabel(subset.map(r=>r.key))+" · "+subset.length+" logged nights"+(subset.length?" · "+mean(subset.map(r=>r.m))+" average":"");
  document.querySelector(".panels").hidden=!subset.length;
  $("night").hidden=!subset.length;
  drawHealth();
  if(!subset.length)return;
  seg("roll7",rolling===7);seg("roll28",rolling===28);
  seg("timeMode",!share);seg("shareMode",share);
  const from=firstDay,to=lastDay;firstDay=subset[0].t;lastDay=subset.at(-1).t;if(detailed)trendChart();else weekly(true,subset);weekdayChart();timingChart();if(detailed)stagesChart();else monthlyStages();firstDay=from;lastDay=to;
  showReadout(focusDate);markAll(focusDate);
}
for(const button of $("range").children)button.onclick=()=>{locked=null;chosen=null;rangeDays=Number(button.dataset.days);draw()};
$("roll7").onclick=()=>{rolling=7;renderExplorer()};
$("roll28").onclick=()=>{rolling=28;renderExplorer()};
$("timeMode").onclick=()=>{share=false;renderExplorer()};
$("shareMode").onclick=()=>{share=true;renderExplorer()};
$("cutoff").onchange=()=>{timingChart();markAll(focusDate)};
let resized;
window.addEventListener("resize",()=>{clearTimeout(resized);resized=setTimeout(renderExplorer,120)});

const health=new Map(), metricLabels={steps:"steps",workouts:"workout minutes",pulse:"bpm",hrv:"ms"};
let training=false, complete=false, syncing=false;
const num=compact;
const pretty=(n,k)=>k==="workouts"?dur(n)+" logged":num(n)+" "+metricLabels[k];
const workoutsOn=d=>health.get(d)?.workouts||[];
function unionSeconds(list){
  let end=0,sec=0;
  for(const w of [...list].sort((a,b)=>a[2].localeCompare(b[2]))){
    const until=Date.parse(w[3]);
    sec+=Math.max(0,until-Math.max(end,Date.parse(w[2])))/1000;
    end=Math.max(end,until);
  }
  return Math.round(sec);
}
const selectedWorkouts=d=>workoutsOn(d).filter(w=>!$("sport").value||w[0]===$("sport").value);
$("sport").onchange=()=>{movement();markAll(focusDate)};
function measure(key,k){
  const list=workoutsOn(key);
  return k==="workouts"?(list.length?unionSeconds(list)/60:null):health.get(key)?.[k]??null;
}
function series(k){
  return [...health.keys()].sort().map(key=>({key,t:Date.parse(key),m:dates.get(key),v:measure(key,k)})).filter(r=>r.v!=null&&r.t>=firstDay&&r.t<=lastDay);
}
function scale(g,max,min=0){
  const {lo,hi,ticks}=ticksFor(min,max,4);

  const y=v=>g.y(v-lo,hi-lo||1);
  for(const i of ticks){
    const label=compact(i);
    g.s+=line(g.left,y(i),g.end,y(i))+textAt(g.left-7,y(i)+3,label,"end");
  }
  return y;
}
function blankChart(id,msg){
  if(id==="stage")stageRead(null);
  chartState.delete(id+"Plot");
  const el=$(id+"Plot");if($(el.id+"Data")){$(el.id+"Data").hidden=true;$(el.id+"Labels").disabled=true}el.replaceChildren();el.tabIndex=-1;el.removeAttribute("aria-label");
  el.onpointermove=el.onclick=el.onkeydown=el.onblur=el.onpointerleave=null;
  $(id+"Key")?.replaceChildren();note(id,msg);
}
function movement(){
  $("sport").hidden=!training;
  const k=training?"workouts":"steps",a=series(k).map(r=>training?{...r,v:unionSeconds(selectedWorkouts(r.key))/60}:r).filter(r=>!training||r.v>0),c=warm;
  seg("walk",!training);seg("train",training);
  $("moveSub").textContent=(training?"Session minutes by start date. Overlaps count once.":"Daily step totals.")+" Orange weekdays · Dark orange weekends.";
  if(!a.length)return blankChart("move","No "+metricLabels[k]+" recorded in this period.");
  if(!training&&!detailed){$("moveSub").textContent="Weekly median of recorded daily steps";return weekly(false,a)}
  const g=axes("movePlot",222,42),y=scale(g,Math.max(1,...a.map(r=>r.v))),width=Math.max(.8,(g.end-g.left)/((lastDay-firstDay)/dayMs+1)*.76);
  timeAxis(g);
  for(const r of a){
    const x=g.x(r.t),h=y(r.v),color=axis(r.key)>4?weekendColour:c;
    g.s+=rect(x-width/2,h,width,Math.max(.8,g.b-h),color);
    const names=selectedWorkouts(r.key).slice(0,5).map(w=>w[0].replaceAll("_"," ").toLowerCase()+" "+num(w[1]/60)+"m");
    g.points.push({r,x,y:h,tip:pretty(r.v,k)+(training?"\\n"+names.join(" · "):"")});
  }
  const done=a.filter(r=>r.key!==today),v=done.map(r=>r.v);
  if(done.length)g.s+=line(g.left,y(median(v)),g.end,y(median(v)),"#fff5e1",1.3,"3 4");
  mount(g,k,true);legend("move",[[c,"Weekday"],[weekendColour,"Weekend"],["#fff5e1","Median","line"]]);
  if(!done.length)return note("move","Waiting for a completed day.");
  const peak=done.reduce((a,b)=>a.v>b.v?a:b),counts=new Map();
  for(const r of done)for(const [kind] of selectedWorkouts(r.key))counts.set(kind,(counts.get(kind)||0)+1);
  const top=[...counts].sort((a,b)=>b[1]-a[1])[0];
  const total=v.reduce((a,b)=>a+b,0);
  note("move",training?"<strong>"+dur(total)+" logged</strong> across "+done.length+(done.length===1?" workout day. ":" workout days. ")+"Most frequent · "+top[0].replaceAll("_"," ").toLowerCase()+" ("+top[1]+" sessions).":"Your median was <strong>"+pretty(median(v),k)+"</strong> across "+done.length+" recorded days. "+done.filter(r=>r.v>=10000).length+" reached 10K steps.",
    "Peak · "+stamp(peak.t)+" with "+pretty(peak.v,k)+". "+(training&&peak.v>=480?"Check long recordings · "+done.filter(r=>r.v>=480).length+" days reached 8h of elapsed sessions, including pauses. ":"")+"Today is excluded here.");
}
function heart(k,c){
  const a=series(k),v=a.map(r=>r.v),unit=metricLabels[k];
  $(k+"Headline").textContent=(k==="pulse"?"Resting HR · ":"HRV · ")+(v.length?pretty(median(v),k)+" median":"No readings");
  if(!a.length)return blankChart(k,"No measurements for these dates.");
  const g=axes(k+"Plot",202,36),y=scale(g,Math.max(...v)+2,Math.max(0,Math.min(...v)-2));
  timeAxis(g);
  g.s+=rect(g.left,y(quant(v,.75)),g.end-g.left,y(quant(v,.25))-y(quant(v,.75)),"#74717d32");
  let path="",prev=0;
  for(const r of a){
    const x=g.x(r.t),h=y(r.v),week=a.filter(d=>d.t<=r.t&&d.t>r.t-7*dayMs).map(d=>d.v);
    g.s+=dot(x,h,a.length>100?2:3,blue,detailed?.78:.48);
    if(week.length>=4){path+=(prev===r.t-dayMs?"L":"M")+x+" "+y(median(week));prev=r.t}
    g.points.push({r,x,y:h,tip:pretty(r.v,k)+(week.length>=4?"\\n7-day median · "+pretty(median(week),k):"")});
  }
  g.s+='<path stroke="'+c+'" stroke-width="2.9" fill="none" d="'+path+'"/>';
  mount(g,k==="pulse"?"Resting heart rate":"Heart rate variability",true);
  legend(k,[[blue,"Daily"],[c,"7-day median","line"]]);
  const period=i=>a.filter(r=>r.t>lastDay-(i+1)*14*dayMs&&r.t<=lastDay-i*14*dayMs).map(r=>r.v);
  const l=period(0),p=period(1),enough=Math.min(l.length,p.length)>=7;
  const diff=enough?Math.round((median(l)-median(p))*10)/10:0;
  note(k,enough?"The latest 14-day median was <strong>"+pretty(median(l),k)+"</strong>, "+(diff===0?"unchanged from":compact(Math.abs(diff))+" "+unit+(diff>0?" above":" below"))+" the previous fortnight.":"The middle half of readings fell between "+num(quant(v,.25))+" and "+pretty(quant(v,.75),k)+".",
    a.length+" readings · "+(enough?l.length+" recent and "+p.length+" prior days compared.":"At least 7 readings per fortnight needed for a trend."));
}
function pairs(){
  const k=$("compare").value,prior=k==="steps"||k==="workouts";
  $("pairSub").textContent="Sleep duration along the bottom · "+({steps:"steps on the previous day",workouts:"session minutes on the previous day",pulse:"resting heart rate (bpm) on the wake date",hrv:"HRV (ms) on the wake date"})[k]+" up the side. "+(k==="workouts"?"Workout days only.":"");
  const a=subset.map(r=>({...r,v:measure(iso(r.t-(prior?dayMs:0)),k)})).filter(r=>r.v!=null);
  if(!a.length)return blankChart("pair","No matching records. Try a different measure or time range.");
  const g=axes("pairPlot",240,42,18),values=a.map(r=>r.v);
  const y=scale(g,Math.max(...values)+1,prior?0:Math.max(0,Math.min(...values)-2));
  const max=Math.max(10,Math.ceil(Math.max(...a.map(r=>r.m))/120)*2),x=m=>g.left+m/(max*60)*(g.end-g.left);
  for(let i=0;i<=max;i+=2)g.s+=textAt(x(i*60),g.b+20,i+"h");
  g.s+=line(x(480),g.top,x(480),g.b,neutral,1,"4 4");
  for(const r of a){
    const px=x(r.m),py=y(r.v);
    g.s+=r.m<480?square(px,py,3.2):dot(px,py,3.8,green,.78);
    g.points.push({r,x:px,y:py,tip:(prior?stamp(r.t-dayMs)+" · ":"")+pretty(r.v,k)});
  }
  mount(g,"Sleep and "+metricLabels[k]);const low=a.filter(r=>r.m<480).map(r=>r.v),high=a.filter(r=>r.m>=480).map(r=>r.v);
  legend("pair",[[theme.contrast,"Under 8h · "+low.length,"square"],[green,"8h or more · "+high.length]]);
  const diff=median(high)-median(low),pct=median(low)?100*diff/median(low):null;
  note("pair",Math.min(low.length,high.length)<5?"Five matched nights per group needed.":({steps:"Steps the day before",workouts:"Workout minutes the day before",pulse:"Resting HR after",hrv:"HRV after"})[k]+" 8h+ nights had a median of <strong>"+pretty(median(high),k)+"</strong> vs <strong>"+pretty(median(low),k)+"</strong> for shorter nights."+(pct==null?"":(Math.abs(pct)<10?" A small gap of ":" A gap of ")+compact(Math.abs(pct))+"%."),
    a.length+" of "+subset.length+" nights matched. This comparison cannot tell you what caused the difference.");
}
function drawHealth(){

  if(!health.size)return;
  $("signalGrid").hidden=false;
  $("activityPeriod").textContent=rangeLabel(selectedDates().filter(k=>health.has(k)));studio();movement();heart("pulse",teal);heart("hrv",violet);pairs();
}

$("walk").onclick=()=>{training=false;headlines();movement();markAll(focusDate)};
$("train").onclick=()=>{training=true;headlines();movement();markAll(focusDate)};
$("compare").onchange=()=>{pairs();markAll(focusDate)};
const allKeys=()=>[...new Set([...dates.keys(),...health.keys()])].sort();
function csvText(workouts){
  const rows=[workouts?["date_local","activity","start_utc","end_utc","elapsed_seconds"]:["date","weekday","sleep_minutes","sleep_start_london","wake_london","awake_minutes","deep_minutes","light_minutes","rem_minutes","steps","resting_heart_rate_bpm","average_hrv_ms","workout_count","workout_elapsed_seconds","workout_types","today_partial","active_kcal","total_kcal","distance_km","floors","active_minutes","light_activity_min","moderate_activity_min","vigorous_activity_min","active_zone_minutes","sedentary_min","vo2_max_ml_kg_min","vo2_estimated_flag","run_vo2_max","avg_recorded_speed_kmh","weight_kg","breaths_per_min","overnight_skin_c","skin_baseline_c","skin_delta_c","avg_spo2_pct","spo2_lower_pct","spo2_upper_pct","fat_burn_min","cardio_min","peak_min","outside_zones_min","fat_burn_kcal","cardio_kcal","peak_kcal","outside_zones_kcal"]];
  for(const d of allKeys()){
    const s=sessions.get(d)||{},r=health.get(d)||{},w=workoutsOn(d);
    if(workouts){for(const [kind,sec,start,end] of w)rows.push([d,kind,start,end,sec]);continue}
    rows.push([d,weekdays[axis(d)],dates.get(d),s.start==null?null:clock(s.start),s.wake==null?null:clock(s.wake),s.awake,...(s.stages||[null,null,null]),r.steps,r.pulse,r.hrv,w.length||null,w.length?unionSeconds(w):null,w.map(v=>v[0]).join("|"),Number(d===today),r.active,r.total,r.km,r.floors,r.minutes,r.light,r.moderate,r.vigorous,r.azm,r.still,r.vo2,r.estimated,r.run,r.speed,r.kg,r.resp,r.temp,r.base,r.change,r.oxy,r.oxyLow,r.oxyHigh,r.minFAT_BURN,r.minCARDIO,r.minPEAK,r.minOUT_OF_RANGE,r.calFAT_BURN,r.calCARDIO,r.calPEAK,r.calOUT_OF_RANGE]);
  }
  // All fields are validated dates, numbers, clock strings, or enum names.
  return rows.map(row=>row.join(",")).join("\\r\\n")+"\\r\\n";
}
function download(workouts){
  if(!complete)return;
  const link=document.createElement("a");
  link.download="cycle-signals-"+(workouts?"workouts":"daily")+"-"+today+".csv";
  const url=URL.createObjectURL(new Blob([csvText(workouts)],{type:"text/csv;charset=utf-8"}));
  link.href=url;document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(url),30000);
}
$("dailyFile").onclick=()=>download(false);
$("gymFile").onclick=()=>download(true);
$("retryHealth").onclick=loadHealth;

const ink=theme.text,grid=theme.grid;

const units={sleep:"asleep",active:"active kcal",total:"kcal",steps:"steps",vo2:"ml/kg/min",hrv:"ms",pulse:"bpm",resp:"breaths/min",change:"°C",oxy:"%",temp:"°C",km:"km",still:"min",minutes:"min",azm:"zone min",workouts:"min",deep:"min",rem:"min",awake:"min",kg:"kg",floors:"floors",speed:"km/h"};
const metric=(k,f)=>f==="sleep"?dates.get(k):f==="deep"?sessions.get(k)?.stages?.[0]:f==="rem"?sessions.get(k)?.stages?.[2]:f==="awake"?sessions.get(k)?.awake:measure(k,f);
const formatValue=(v,f)=>f==="sleep"?dur(v):compact(v)+" "+units[f];
const calendarRow=key=>({key,t:Date.parse(key),m:dates.get(key)});
const yearKeys=()=>{const [start,end]=limits();return allKeys().filter(k=>Date.parse(k)>=start&&Date.parse(k)<=end)};
function labelAt(x,y,t,c,size=12,anchor="start",weight=500){
 return '<text x="'+x+'" y="'+y+'" text-anchor="'+anchor+'" style="fill:'+c+';font-size:'+size+'px;font-weight:'+weight+'">'+t+'</text>';
}
let detailed=false;
$("simple").onclick=()=>{detailed=false;renderExplorer()};
$("detailed").onclick=()=>{detailed=true;renderExplorer()};
function spark(k,last){
 const values=Array.from({length:14},(_,i)=>metric(iso(last-(13-i)*dayMs),k));
 const a=values.filter(Number.isFinite);if(a.length<7)return "";
 const min=Math.min(...a),max=Math.max(...a),c={sleep:green,steps:warm,pulse:teal,vo2:slate}[k];
 let path="",dots="",pen=false;
 values.forEach((v,i)=>{
  if(!Number.isFinite(v)){pen=false;return}
  const x=3+i*7,y=max===min?19:32-26*(v-min)/(max-min);
  path+=(pen?"L":"M")+x+" "+y;pen=true;
  dots+=dot(x,y,(i===13?3:1.4),c);
 });
 return '<svg aria-hidden="true" viewBox="0 0 98 38"><path d="'+path+'" stroke="'+c+'" stroke-width="2" stroke-linejoin="round" fill="none"/>'+dots+'</svg>';
}
function periodGroups(rows,monthly=false){
 const groups=new Map();
 for(const r of rows){
  const start=monthly?Date.parse(r.key.slice(0,7)+"-01"):r.t-axis(r.key)*dayMs;
  const end=monthly?Date.UTC(year,new Date(start).getUTCMonth()+1,0):start+6*dayMs;
  if(!groups.has(start))groups.set(start,{start:Math.max(start,firstDay),end:Math.min(end,lastDay),items:[]});
  groups.get(start).items.push(r);
 }
 return [...groups.values()].map(b=>({...b,t:(b.start+b.end)/2,title:monthly?fmt(new Date(b.start),{month:"long"}):stamp(b.start)+" – "+stamp(b.end)}));
}
function weekly(isSleep,a){
 const id=isSleep?"trend":"move",g=axes(id+"Plot",225,42,24),groups=periodGroups(a);
 const val=b=>isSleep?average(b.items.map(r=>r.m)):median(b.items.map(r=>r.v));
 const max=Math.max(isSleep?540:1,...groups.map(val));
 let y;
 if(isSleep){
  const floor=Math.max(0,Math.floor(Math.min(360,...groups.map(val))/120)*120),hi=Math.ceil(max/120)*120;
  y=n=>g.y(n-floor,hi-floor);
  for(let i=floor;i<=hi;i+=120)g.s+=line(g.left,y(i),g.end,y(i),grid)+textAt(g.left-7,y(i)+4,i/60+"h","end");
  g.s+=line(g.left,y(480),g.end,y(480),neutral,1.5,"5 5");
 }else y=scale(g,max);
 timeAxis(g);
 let prev;
 for(const b of groups){
  const x=g.x(b.t),v=val(b),py=y(v),width=Math.min(54,(g.end-g.left)*5.2/((lastDay-firstDay)/dayMs+1));
  if(isSleep){
   if(prev&&b.start===prev.end+dayMs)g.s+=line(prev.x,prev.py,x,py,green+"2B",11)+line(prev.x,prev.py,x,py,green,2.5);
   g.s+=dot(x,py,4.5,green)+dot(x,py,1.9,"white");
   prev={x,py,end:b.end};
  }else g.s+=rect(x-width/2,py,width,g.b-py,warm);
  g.points.push({x,y:py,r:b.items[0],group:b.title,tip:(isSleep?dur(v):compact(v)+" steps")+" · "+b.items.length+" recorded days"});
 }
 mount(g,isSleep?"Weekly mean sleep":"Weekly median daily steps",true);
 legend(id,isSleep?[[neutral,"8h goal","line"]]:[]);
 note(id,isSleep?"Mean sleep per night · "+mean(a.map(r=>r.m)):"Median daily steps · "+compact(median(a.map(r=>r.v))),"Weeks start on Monday. Only logged days within the selected range contribute, including partial weeks.");
}
function monthlyStages(){
 const data=subset.filter(r=>r.stages&&r.stages.some(Boolean));
 if(!data.length)return blankChart("stage","No complete stage estimates.");
 const g=axes("stagePlot",292,42,12),a=periodGroups(data,true),w=(g.end-g.left)/a.length;
 const names=["Deep","Light","REM"],tones=theme.stages;
 const parts=a.map(b=>names.map((_,i)=>average(b.items.map(r=>r.stages[i]))));
 const total=p=>p.reduce((s,x)=>s+x,0),hi=share?100:Math.max(600,Math.ceil(Math.max(...parts.map(total))/120)*120);
 if(!share)hoursAxis(g,hi,120);
 else for(let i=0;i<=100;i+=25)g.s+=line(g.left,g.y(i,100),g.end,g.y(i,100),grid)+textAt(g.left-7,g.y(i,100)+3,i+"%","end");
 a.forEach((b,i)=>{
  const x=g.left+(i+.5)*w,p=parts[i],width=Math.min(92,w*.8);
  let base=0;
  p.forEach((n,j)=>{const next=base+(share?100*n/total(p):n);g.s+=rect(x-width/2,g.y(next,hi),width,g.y(base,hi)-g.y(next,hi),tones[j]);base=next});
  g.s+=textAt(x,g.b+18,b.title.slice(0,3));
  stageLabels(g,x,width,p,hi);
  g.points.push({x,y:g.y(base,hi),parts:p,group:b.title+" · "+b.items.length+" nights",r:b.items[0],tip:"Total · "+dur(total(p))+"\\n"+names.map((s,j)=>s+" "+(stageValues(p)[j+1])).join(" · ")});
 });
 mount(g,"Monthly sleep stages",true);legend("stage",names.map((n,i)=>[tones[i],n]));
 note("stage","Complete breakdowns for "+data.length+" of "+subset.length+" nights.");
}
function hourlyMean(data,mode){
 const colour=mode==="heart"?teal:mode==="active"?ochre:warm;
 const g=axes("clockPlot",225,49,15),w=(g.end-g.left)/24;
 const bins=Array.from({length:24},(_,h)=>{const vals=data.map(r=>r[h]).filter(Number.isFinite);return {h,n:vals.length,v:vals.length?average(vals):null}});
 const valid=bins.filter(b=>b.n);
 const y=scale(g,Math.max(1,...valid.map(b=>b.v)));
 for(const b of bins){
  const x=g.left+w*(b.h+.5);
  if(b.h%(g.w<530?4:2)===0)g.s+=textAt(x,g.b+18,String(b.h).padStart(2,"0")+"h");
  if(!b.n)continue;
  g.s+=rect(x-w*.36,y(b.v),w*.72,g.b-y(b.v),colour);
  g.points.push({x,y:y(b.v),group:String(b.h).padStart(2,"0")+":00 · "+b.n+" days",r:{},tip:formatValue(b.v,mode==="heart"?"pulse":mode)});
 }
 mount(g,"Average by hour",true);$("clockKey").replaceChildren();
 const top=valid.filter(b=>b.n>=7).sort((a,b)=>b.v-a.v)[0];
 note("clock",top?"Highest hourly mean at "+String(top.h).padStart(2,"0")+":00 · "+formatValue(top.v,mode==="heart"?"pulse":mode):"Fewer than seven observations per hour.","London time. Only recorded hours contribute. At least seven observations per hour are required to identify a peak.");
}

const measures={steps:"Steps",sleep:"Sleep duration",active:"Active calories",total:"Total calories",pulse:"Resting heart rate",hrv:"Heart rate variability",vo2:"VO₂ max",resp:"Breathing rate",temp:"Night skin temperature",change:"Temperature vs baseline",oxy:"Blood oxygen",km:"Distance",still:"Sedentary minutes",minutes:"Active minutes",azm:"Active Zone Minutes",workouts:"Workout minutes",deep:"Deep sleep",rem:"REM sleep",awake:"Time awake",kg:"Weight",floors:"Floors",speed:"Recorded speed"};
const selectedDates=()=>yearKeys().filter(k=>Date.parse(k)>=firstDay&&Date.parse(k)<=lastDay);
const listDays=()=>Array.from({length:Math.round((lastDay-firstDay)/dayMs)+1},(_,i)=>iso(firstDay+i*dayMs));
function energy(){
 const f=$("fuel").value,small=$("fuelPlot").clientWidth<550;
 const a=series(f).filter(r=>r.key!==today);
 if(!a.length)return blankChart("fuel",syncing?"Loading energy readings…":"No completed days with energy readings in this period.");
 const groups=[["Cycling",/BIK|CYCL|SPIN/],["Running",/RUN/],["Strength",/STRENGTH|WEIGHT|RESISTANCE/],["Walking only",/^WALK/],["Other sport",/./],["No session",null]];
 for(const r of a){
   const names=workoutsOn(r.key).map(w=>w[0]);
   r.types=groups.slice(0,3).map(([,re])=>names.some(n=>re.test(n)));
   const walk=names.length&&names.every(n=>/^WALK/.test(n));
   r.types.push(walk,!!names.length&&!walk&&!r.types.some(Boolean),!names.length);
 }
 const sets=groups.map(([name],i)=>({name,rows:a.filter(r=>r.types[i]),c:[green,blue,gold,violet,theme.contrast,theme.fitness[0]][i]||neutral})).filter(d=>d.rows.length);
 if(!detailed){
  for(const s of sets)s.med=median(s.rows.map(r=>r.v));
  sets.sort((a,b)=>b.med-a.med);
  const g=axes("fuelPlot",sets.length*53+26,small?93:132,small?55:94),max=Math.max(1,...sets.map(s=>s.med));
  sets.forEach((s,i)=>{
   const y=29+i*53,width=(g.end-g.left)*s.med/max;
   g.s+=labelAt(g.left-10,y-1,s.name,ink,small?11:14,"end",600)+labelAt(g.left-10,y+14,s.rows.length+(s.rows.length<20?"d · small":" days"),neutral,11,"end")+rect(g.left,y-9,width,18,s.c)+(showLabels("fuelPlot")?labelAt(g.left+width+8,y+4,num(s.med),ink,13):"");
   g.points.push({x:g.left+width,y,group:s.name,r:s.rows[0],tip:prettyEnergy(s.med,f)+" · "+s.rows.length+" days"});
  });
  mount(g,"Median energy by sport");note("fuel","Small samples have fewer than 20 days.","No session means no logged workout. Activity categories can overlap.");return;
 }
 const g=axes("fuelPlot",sets.length*59+52,small?91:144,small?13:98);
 const {hi,ticks}=ticksFor(0,Math.max(...a.map(r=>r.v)),small?4:6,true),X=v=>g.left+(g.end-g.left)*v/hi;
 for(const v of ticks){
   g.s+=line(X(v),10,X(v),g.b,grid,1,"2 3")+textAt(X(v),g.b+19,num(v),v===0?"start":v===hi?"end":"middle");
 }
 sets.forEach((s,i)=>{
  const y=39+59*i,x0=g.left-8;s.med=median(s.rows.map(r=>r.v));
  const spreadWidth=small?2:3;
  g.s+=labelAt(x0-7,y-1,s.name,ink,small?10:13,"end",650)+labelAt(x0-7,y+13,s.rows.length+(s.rows.length<20?"d · small":" days"),ink,10,"end");
  for(const r of s.rows){
   const py=y+((r.t/dayMs*17)%35)-17;
   g.s+=dot(X(r.v),py,spreadWidth,s.c,.7);
   g.points.push({x:X(r.v),y:py,r,tip:s.name+" · "+prettyEnergy(r.v,f)});
  }
  const x=X(s.med);
  g.s+='<path d="M'+x+' '+(y-6)+'l6 6 -6 6 -6 -6Z" fill="white" stroke="'+ink+'" stroke-width="1.6"/>';
  if(!small&&showLabels("fuelPlot"))g.s+=labelAt(g.end+12,y+4,num(s.med)+" kcal",ink,12,"start",650);
 });
 g.points.sort((a,b)=>a.r.t-b.r.t);mount(g,"Energy by activity");
 const ranked=sets.filter(s=>s.rows.length>=5).sort((a,b)=>b.med-a.med);
 note("fuel",ranked.length?"<strong>"+ranked[0].name+"</strong> had the highest median at "+prettyEnergy(ranked[0].med,f)+" across "+ranked[0].rows.length+" days.":"Five days per group are needed to compare medians.", "Small samples have fewer than 20 days. No session means no logged workout. Daily calorie estimates include the whole day.");
}
const prettyEnergy=(v,k)=>num(v)+(k==="active"?" active kcal":" kcal");
function fitness(){
 const g=axes("fitPlot",338,47,20);timeAxis(g);const changes=[];
 for(const [i,k] of ["vo2","pulse"].entries()){
   const a=series(k),v=a.map(r=>r.v),c=i?teal:slate,top=30+i*153;
   g.s+=labelAt(3,top-12,(i?"Resting pulse · bpm":"VO₂ max · ml/kg/min")+"   /   "+v.length+" days",ink,12,"start",650);
   if(!a.length)continue;
   const {lo,hi,ticks}=ticksFor(Math.min(...v),Math.max(...v),4),Y=n=>top+104*(hi-n)/(hi-lo);
   for(const val of ticks)g.s+=line(g.left,Y(val),g.end,Y(val),grid,.8,"2 3")+textAt(g.left-8,Y(val)+3,compact(val),"end");
   let path="",last=0;
   for(const r of a){
    const x=g.x(r.t),y=Y(r.v),week=a.filter(z=>z.t<=r.t&&z.t>r.t-7*dayMs);
    if(week.length>=4){path+=(r.t===last+dayMs?"L":"M")+x+" "+Y(median(week.map(z=>z.v)));last=r.t}
    g.s+=dot(x,y,2.6,blue,detailed?.8:.48);
    const both=["vo2","pulse"].filter(j=>measure(r.key,j)!=null).map(j=>measures[j]+" · "+formatValue(measure(r.key,j),j)).join("\\n");
    g.points.push({r,x,y,series:k,tip:both});
   }
   g.s+='<path d="'+path+'" fill="none" stroke="'+c+'" stroke-width="3"/>';
   if(v.length>=28)changes.push((i?"resting pulse":"VO₂ max")+" went from "+formatValue(median(v.slice(0,14)),k)+" to <strong>"+formatValue(median(v.slice(-14)),k)+"</strong>");
 }
 g.points.sort((a,b)=>a.r.t-b.r.t);mount(g,"Fitness and resting pulse");legend("fit",[[blue,"Daily"],[slate,"VO₂ max median","line"],[teal,"Pulse median","line"]]);
 note("fit",changes.length?"Comparing the first and last 14 readings, "+changes.join(" and ")+".":"At least 28 readings are needed to compare the first and last 14.","The two plots use separate scales. Google’s daily VO₂ max is an estimate, distinct from individual running tests.");
}
function recovery(){
 const keys=["pulse","hrv","resp","temp","oxy"],names=["Resting HR","HRV","Breathing","Skin temp.","Oxygen"];
 const g=axes("recoverPlot",242,84,18),width=(g.end-g.left)/listDays().length,counts={},extreme={};
 timeAxis(g);
 keys.forEach((k,i)=>{
   const a=series(k),v=a.map(r=>r.v),lo=quant(v,.25),hi=quant(v,.75),y=29+i*40;
   g.s+=labelAt(0,y+4,names[i],ink,11);
   g.s+=rect(g.left,y-14,g.end-g.left,28,"#24262b");
   for(const r of a){
     const x=g.x(r.t),n=r.v<lo?0:r.v>hi?2:1;
     counts[r.key]=(counts[r.key]||0)+1;
     if(n!==1)extreme[r.key]=(extreme[r.key]||0)+1;
     g.s+=rect(x-width/2,y-14,Math.max(.7,width-.65),28,k==="oxy"?theme.neutral:[theme.contrast,gold,green][n]);
     g.points.push({r,x,y,tip:names[i]+" · "+formatValue(r.v,k)+"\\nMiddle half · "+formatValue(lo,k)+" – "+formatValue(hi,k)});
   }
 });
 g.points.sort((a,b)=>a.r.t-b.r.t);mount(g,"Recovery readings by date");
 legend("recover",[[theme.contrast,"Lower quarter"],[gold,"Middle half"],[green,"Upper quarter"],[theme.neutral,"Oxygen recorded"]]);
 const full=Object.keys(counts).filter(d=>counts[d]===5),outliers=full.filter(d=>extreme[d]>=4);
 note("recover",full.length>=10?"On <strong>"+outliers.length+" of "+full.length+" complete dates</strong>, four or more readings were outside their usual middle half.":"Only "+full.length+" dates have all five measurements.",outliers.length?"Most recent · "+outliers.slice(-3).map(d=>stamp(Date.parse(d))).join(", ")+". A mix of high and low values can contribute.":"Quartiles are calculated separately for each measure.");
}
function correlation(a){
 const mx=average(a.map(p=>p.x)),my=average(a.map(p=>p.y));
 let xx=0,yy=0,xy=0;
 for(const p of a){xx+=(p.x-mx)**2;yy+=(p.y-my)**2;xy+=(p.x-mx)*(p.y-my)}
 return xx&&yy?{r:xy/Math.sqrt(xx*yy),slope:xy/xx,mx,my}:null;
}
function relate(){
 const u=$("varX").value,v=$("varY").value,lag=+$("lag").value;
 const a=selectedDates().filter(d=>d!==today&&Date.parse(d)+lag*dayMs<=lastDay).map(d=>{
  const next=iso(Date.parse(d)+lag*dayMs);return {d,next,x:metric(d,u),y:metric(next,v)};
 }).filter(p=>p.next!==today&&Number.isFinite(p.x)&&Number.isFinite(p.y));
 $("formula").textContent=measures[u]+" across · "+measures[v]+" vertically "+(lag?lag+" day"+(lag===1?"":"s")+" later":"on the same date")+". Each dot is a completed pair.";
 if(!lag&&u===v)return blankChart("corr","Choose different measures or add a time lag.");
 if(a.length<2)return blankChart("corr","Too few matching dates. Try a longer period or another measure.");
 const b=correlation(a),g=axes("corrPlot",320,53,24);
 const extent=(axis,k)=>{const vals=a.map(p=>p[axis]),max=Math.max(...vals);return ticksFor(Math.min(...vals),max,k==="sleep"?Math.max(1,max/120):5,["sleep","total","active","steps"].includes(k),k==="sleep"?60:1)};
 const {lo:l,hi:r,ticks:xt}=extent("x",u),{lo,hi,ticks:yt}=extent("y",v),X=n=>g.left+(g.end-g.left)*(n-l)/(r-l),Y=n=>g.y(n-lo,hi-lo);
 const tick=(n,k)=>k==="sleep"?compact(n/60)+"h":compact(n);
 for(const x of xt)g.s+=line(X(x),g.top,X(x),g.b,grid)+textAt(X(x),g.b+17,tick(x,u));
 for(const y of yt)g.s+=line(g.left,Y(y),g.end,Y(y),grid)+textAt(g.left-7,Y(y)+4,tick(y,v),"end");


 if(b&&a.length>=14){
   const py=x=>b.my+b.slope*(x-b.mx);
   g.s+='<defs><clipPath id="fitBounds">'+rect(g.left,g.top,g.end-g.left,g.b-g.top,"white")+'</clipPath></defs><g clip-path="url(#fitBounds)">'+line(X(l),Y(py(l)),X(r),Y(py(r)),gold,2.4,"5 4")+'</g>';
 }
 for(const p of a){
  const x=X(p.x),y=Y(p.y),row=calendarRow(p.d);
  g.s+=dot(x,y,4.5,blue,.75);
  g.points.push({x,y,r:row,tip:measures[u]+" · "+formatValue(p.x,u)+"\\n"+stamp(Date.parse(p.next))+" · "+measures[v]+" · "+formatValue(p.y,v)});
 }
 mount(g,"Paired observations");
 legend("corr",b&&a.length>=14?[[gold,"Linear trend","line"]]:[]);

 note("corr",!b?"One measure is constant, so correlation is undefined.":a.length<14?"Only "+a.length+" matching dates. At least 14 are required for a trend.":"<strong>Pearson r = "+b.r.toFixed(2)+"</strong> across "+a.length+" pairs. "+(Math.abs(b.r)<.15?"Little linear association in these dates.":b.r>0?"Higher values tended to occur together.":"Higher values of the first measure tended to pair with lower values of the second."),"Missing observations and today are excluded. Repeated patterns, shared calculations and chance can influence this result. It cannot establish cause.");
}

function bodyClock(){
 const mode=$("clockMode").value,el=$("clockPlot"),keys=listDays(),w=el.clientWidth;
 const left=53,top=26,wide=(w-left-4)/24,pitch=Math.min(8,Math.max(1,315/keys.length)),h=top+keys.length*pitch+5;
 const data=keys.map(key=>{
   const slots=Array(24).fill(null);
   for(const v of Object.values(health.get(key)?.hours||{})){
     if(!Number.isFinite(v[mode]))continue;
     const old=slots[v.hour];slots[v.hour]=old==null?v[mode]:mode==="heart"?(old+v[mode])/2:old+v[mode];
   }
   return slots;
 });
 const values=data.flat().filter(Number.isFinite);
 $("clockRead").textContent="";
 if(!values.length)return blankChart("clock",mode==="heart"?"Choose Load heart rate to add the hourly averages. This can take several minutes.":"Waiting for recorded hours.");
 el.onkeydown=el.onclick=el.onpointermove=el.onpointerleave=el.onblur=null;if(!detailed)return hourlyMean(data,mode);chartState.delete("clockPlot");
 const canvas=document.createElement("canvas"),dpr=Math.min(2,devicePixelRatio||1);
 canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);canvas.style.height=h+"px";
 el.replaceChildren(canvas);el.tabIndex=0;const c=canvas.getContext("2d");c.scale(dpr,dpr);
 c.font="11px system-ui";c.fillStyle=ink;c.textAlign="center";
 const hh=n=>String(n).padStart(2,"0")+":00";
 for(let i=0;i<24;i+=w<550?4:2)c.fillText(hh(i),left+(i+.5)*wide,15);
 const ramp=mode==="heart"?theme.heart:theme.movement;
 const low=mode==="heart"?quant(values,.05):0,cap=quant(values.filter(n=>n>0).length?values.filter(n=>n>0):values,.95);
 const fmtHour=n=>n==null?"No reading":mode==="heart"?num(n)+" bpm":formatValue(n,mode);
 const table=labelTools(el,"Hourly readings");
 if(labelMode(el.id)==="all")listValues(table,["Date",...data[0].map((_,j)=>hh(j))],data.map((row,i)=>[stamp(Date.parse(keys[i])),...row.map(fmtHour)]));
 c.textAlign="right";let last=-100;
 data.forEach((slots,i)=>{
   const y=top+i*pitch;
   if((i===0||keys[i].endsWith("-01")||keys.length<=40)&&y-last>24){
    c.fillStyle=ink;c.fillText(stamp(Date.parse(keys[i])),left-6,y+5);last=y;
   }
   slots.forEach((v,j)=>{
    c.fillStyle=v==null?"#24262b":ramp[Math.round(Math.min(1,Math.max(0,(v-low)/(cap-low||1)))*(ramp.length-1))];
    c.fillRect(left+j*wide,y,wide-.7,pitch-.15);
   });
 });
 const marker=document.createElement("div");marker.style.cssText="position:absolute;pointer-events:none;outline:2px solid #252a28;background:#ffffff33";el.append(marker);
 let i=keys.length-1,j=12;
 function selectHour(r,s){
   i=Math.min(keys.length-1,Math.max(0,r));j=Math.min(23,Math.max(0,s));
   Object.assign(marker.style,{left:left+j*wide+"px",top:top+i*pitch+"px",width:wide+"px",height:pitch+"px"});
   $("clockRead").textContent=stamp(Date.parse(keys[i]))+" · "+hh(j)+"–"+hh((j+1)%24)+" · "+fmtHour(data[i][j]);
   markAll(keys[i]);
 }
 marker.hidden=true;
 function pointer(e){
   marker.hidden=false;const b=canvas.getBoundingClientRect();
   selectHour(Math.floor((e.clientY-b.top-top)/pitch),Math.floor((e.clientX-b.left-left)/wide));
 }
 el.onpointermove=e=>{if(e.pointerType!=="touch")pointer(e)};
 el.onclick=e=>{pointer(e);pinNight(keys[i]);highlight(keys[i])};
 el.onpointerleave=()=>markAll(focusDate);
 el.onkeydown=e=>{
  if(!e.key.startsWith("Arrow"))return;
  e.preventDefault();marker.hidden=false;
  selectHour(i+(e.key==="ArrowDown")-(e.key==="ArrowUp"),j+(e.key==="ArrowRight")-(e.key==="ArrowLeft"));
 };
 legend("clock",ramp.map((x,i)=>[x,i===0?fmtHour(low):i===6?fmtHour(cap)+"+":""]).concat([["#24262b","Missing"]]));
 const bins=data[0].map((_,hour)=>{const a=data.filter((row,i)=>keys[i]!==today&&row[hour]!=null).map(row=>row[hour]);return {hour,n:a.length,m:average(a)}}).filter(b=>b.n>=7).sort((a,b)=>b.m-a.m);
 note("clock",bins.length?"<strong>"+hh(bins[0].hour)+"–"+hh((bins[0].hour+1)%24)+"</strong> had the highest recorded hourly mean at "+fmtHour(bins[0].m)+" across "+bins[0].n+" dates.":"Each hour needs seven recorded dates to compare means.","Only recorded hours contribute. The colour scale caps at the 95th percentile of positive readings. Repeated London hours are combined on the chart and separate in the CSV.");
}
for(const id of ["varX","varY"]){
 for(const [key,name] of Object.entries(measures))$(id).add(new Option(name,key));
 $(id).onchange=relate;
}
$("varX").value="active";$("varY").value="sleep";
$("lag").onchange=relate;$("fuel").onchange=energy;$("clockMode").onchange=bodyClock;

function studio(){

 $("spanText").textContent=rangeLabel(selectedDates());
 energy();fitness();recovery();bodyClock();relate();
}

const originDay=()=>Math.min(Date.parse("2026-03-03"),...[...dates.keys()].map(k=>Date.parse(k)));
function queueFor(group,size){
  const a=[],left=originDay();
  for(let end=Date.parse(today)+dayMs;end>left;end-=size*dayMs)
    a.push({group,start:iso(Math.max(left,end-size*dayMs)),end:iso(end)});
  return a;
}
function mergeRows(rows){
  for(const [key,v] of Object.entries(rows)){
    const row=health.get(key)||{};
    if(v.hours){
      row.hours??={};
      for(const [t,rec] of Object.entries(v.hours))Object.assign(row.hours[t]??={},rec);
      delete v.hours;
    }
    health.set(key,Object.assign(row,v));
  }
}
async function syncWindows(jobs,onProgress){
  const failed=[],length=jobs.length;
  let done=0;
  async function work(){
    while(jobs.length){
      const job=jobs.shift();
      for(let attempt=0;attempt<2;attempt++){
        try{
          const r=await fetch("/signals",{method:"POST",headers:{"X-Sleep-History":"1"},body:JSON.stringify(job),redirect:"error",cache:"no-store"});
          if(!r.ok)throw Error();
          const data=await r.json();mergeRows(data.rows);
          if(data.missing.length){
            if(!attempt)throw Error();
            failed.push({...job,reason:data.missing.join(", ")});
          }
          break;
        }catch{if(attempt)failed.push({...job,reason:job.group});else await pause(1600)}
      }
      onProgress(++done,length);
    }
  }
  await Promise.all([work(),work(),work()]);
  return failed;
}
let pending=[],beatsBusy=false;
function downloadHours(){
  if(!complete||beatsBusy)return;
  const lines=["date_london,hour_london,start_utc,steps,active_kcal,distance_km,avg_bpm,min_bpm,max_bpm"];
  for(const key of allKeys())for(const [t,v] of Object.entries(health.get(key)?.hours||{}).sort(([a],[b])=>a.localeCompare(b)))
    lines.push([key,v.hour,t,v.steps,v.active,v.km,v.heart,v.low,v.high].join(","));
  const link=document.createElement("a");link.download="cycle-signals-hourly-"+today+".csv";
  link.href=URL.createObjectURL(new Blob([lines.join("\\r\\n")+"\\r\\n"],{type:"text/csv;charset=utf-8"}));
  document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(link.href),30000);
}
$("hoursFile").onclick=downloadHours;
$("beats").onclick=async()=>{
  if(syncing||beatsBusy)return;
  beatsBusy=true;$("hoursFile").disabled=true;$("beats").disabled=true;
  const failures=await syncWindows(queueFor("beats",14),(d,n)=>$("beats").textContent="Heart rate · "+d+" / "+n);
  beatsBusy=false;$("hoursFile").disabled=!complete;
  $("beats").disabled=!failures.length;
  $("beats").textContent=failures.length?"Partial HR · retry":"Heart rate added";
  $("clockMode").value="heart";bodyClock();
  $("hourHint").textContent=failures.length?"Hourly heart rate is incomplete. Retry the missing readings before relying on this export.":"Hourly CSV includes heart rate where recorded.";
};
async function loadHealth(){
  if(syncing||cursor||!dates.size)return;
  syncing=true;complete=false;
  $("retryHealth").hidden=true;
  const jobs=pending.length?pending.splice(0):[...queueFor("core",45),...queueFor("body",84),...queueFor("motion",84),...queueFor("burn",14),...queueFor("clock",80)];
  pending=await syncWindows(jobs,(d,n)=>{
    const msg="Syncing activity · "+d+" / "+n+" date ranges";
    $("signalStatus").textContent=msg;$("syncLine").textContent=msg;
    if(d===7||d===15||d===36)requestAnimationFrame(renderExplorer);
  });
  syncing=false;
  const keys=allKeys(),n=keys.reduce((a,k)=>a+workoutsOn(k).length,0);
  complete=!pending.length;
  $("syncLine").textContent=complete?"Google Health · Completed days":"Some data is missing · see exports to retry";
  $("signalStatus").textContent=complete?"Select a day to highlight it across charts.":"Incomplete sync · "+[...new Set(pending.map(x=>x.reason))].join(", ")+". Retry before exporting.";
  $("fileInfo").textContent=complete?keys[0]+" – "+keys.at(-1)+" · "+keys.length+" dates · "+n+" sessions · Includes partial data for today":"Downloads paused until all sources finish.";
  $("dailyFile").disabled=!complete;$("hoursFile").disabled=!complete;$("gymFile").disabled=!complete||!n;$("retryHealth").hidden=complete;$("beats").disabled=!complete;
  const kinds=[...new Set(keys.flatMap(d=>workoutsOn(d).map(w=>w[0])))].sort();
  $("sport").replaceChildren(new Option("All activities",""),...kinds.map(k=>new Option(k.replaceAll("_"," ").toLowerCase(),k)));
  renderExplorer();
  if(["#exports","#signals","#studio","#relations","#clockSection"].includes(location.hash)&&window.scrollY<100)$(location.hash.slice(1)).scrollIntoView();
}

const events=new Map();
const markColour="#fff",warm=green,weekendColour=gold,teal=theme.contrast,slate=violet,neutral=theme.neutral,ochre=blue;
function compact(n){
 const sign=n<0?"−":"",a=Math.abs(n),scale=a>=999500?1e6:a>=999.5?1000:1,x=a/scale;
 return sign+(x>=10?Math.round(x):+(Math.round(x*10)/10).toFixed(1))+(scale===1e6?"M":scale===1000?"K":"");
}
function ticksFor(min,max,count=5,zero=false,unit=1){
 if(zero)min=0;
 if(max<=min)max=min+unit;
 const raw=(max-min)/unit/count,m=10**Math.floor(Math.log10(raw));
 const step=Math.max(unit===60?60:0.1,unit*m*([1,2,5,10].find(v=>v*m>=raw)||10));
 const lo=Math.floor(min/step)*step,hi=Math.ceil(max/step)*step;
 return {lo,hi,ticks:Array.from({length:1+Math.round((hi-lo)/step)},(_,i)=>+(lo+i*step).toFixed(6))};
}
function limits(){
 const last=Math.min(Date.parse(today)-dayMs,Date.UTC(year,11,31));
 return [Math.max(Date.UTC(year,0,1),rangeDays?last-(rangeDays-1)*dayMs:originDay()),last];
}
function rangeLabel(keys){
 const a=keys.filter(Boolean).sort();return a.length?stamp(Date.parse(a[0]))+" – "+stamp(Date.parse(a.at(-1)))+" "+year:"No records in this period";
}
function headlines(){
 const [first,last]=limits();
 const metrics=[["sleep","Sleep","Mean"],["steps","Steps","Median"],["pulse","Resting HR","Median"],["vo2","VO₂ max","Median"]];
 $("scores").innerHTML=metrics.map(([k,name,method])=>{
  const period=i=>Array.from({length:14},(_,j)=>metric(iso(last-(14*i+j)*dayMs),k)).filter(Number.isFinite);
  const a=period(0),b=period(1),stat=k==="sleep"?average:median;
  const val=a.length>=7?stat(a):null,prev=b.length>=7?stat(b):null;
  const delta=val==null||prev==null?null:val-prev;
  const rounded=delta==null?null:k==="sleep"||k==="steps"?Math.round(delta):Math.round(delta*10)/10;
  const change=delta==null?(syncing||(!health.size&&k!=="sleep")?"Loading…":"Insufficient coverage"):rounded===0?"Unchanged":(rounded>0?"+":"−")+compact(Math.abs(rounded))+(k==="sleep"?" min":k==="pulse"?" bpm":k==="steps"?" steps":"");
  const prefix=rounded>0?" rose by ":" fell by ";
  if(k==="sleep")$("trendTitle").textContent=rounded?"Sleep"+prefix+Math.abs(rounded)+" min this fortnight":"Sleep duration";
  if(k==="steps")$("moveTitle").textContent=training?"Your recorded workouts":rounded?"Daily steps"+prefix+compact(Math.abs(rounded))+" this fortnight":"Daily steps";
  return '<article class="'+k+'">'+spark(k,last)+'<span>'+name+' · '+method+'</span><strong>'+(val==null?"—":k==="sleep"?dur(val):compact(val)+(k==="pulse"?" bpm":""))+'</strong><b>'+change+'</b><small>'+a.length+' vs '+b.length+' days</small></article>';
 }).join("");
 $("scoreLabel").textContent=stamp(last-13*dayMs)+" – "+stamp(last)+" vs "+stamp(last-27*dayMs)+" – "+stamp(last-14*dayMs)+" · Completed days only";
 $("dateMark").max=iso(last);$("dateMark").min=iso(first);
}
function updateEvents(){
 const list=$("eventList");list.replaceChildren();
 for(const [d,name] of [...events].sort()){
  const b=document.createElement("button");b.type="button";b.textContent=d+" · "+name+" ×";b.setAttribute("aria-label","Remove "+name+" on "+d);
  b.onclick=()=>{events.delete(d);updateEvents()};list.append(b);
 }
 renderExplorer();
}
$("eventForm").onsubmit=e=>{
 e.preventDefault();const k=$("dateMark").value;
 if(k&&k<today){events.set(k,$("eventName").value);updateEvents()}
};
function eventLines(g){
 if(!detailed&&g.el.id==="stagePlot")return;
 if(!["trendPlot","stagePlot","movePlot","fitPlot","pulsePlot","hrvPlot"].includes(g.el.id))return;
 for(const [date,name] of events){
  const t=Date.parse(date);if(t<firstDay||t>lastDay)continue;
  const x=g.x(t);g.s+=line(x,g.top,x,g.b,neutral,1.5,"4 3")+'<g><title>'+name+' · '+date+'</title>'+labelAt(x,g.top,name.slice(0,1),neutral,12,"middle",700)+'</g>';
 }
}
const navLinks=[...document.querySelectorAll("nav a[href^='#']")];
function activeNav(){
 let current;
 for(const a of navLinks)if(document.getElementById(a.hash.slice(1))?.getBoundingClientRect().top<165)current=a;
 if(scrollY>0&&innerHeight+scrollY>=document.documentElement.scrollHeight-6)current=navLinks.at(-1);
 for(const a of navLinks)if(a===current)a.setAttribute("aria-current","location");else a.removeAttribute("aria-current");
}
window.addEventListener("scroll",activeNav,{passive:true});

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
  if(["#explore","#sleep","#calendar"].includes(location.hash))$(location.hash.slice(1)).scrollIntoView();
  await loadHealth();
}
$("retry").onclick=historyLoad;
add(${JSON.stringify(packet)});
historyLoad();
</script></main></body></html>`;
}

// Set to the exact Cloudflare Access origin and register /route-callback on the Google web client before deployment.
const rideHost="https://your-private-worker.example.invalid";
const callback=rideHost+"/route-callback";
const scopes=["activity_and_fitness","location"].map(x=>"https://www.googleapis.com/auth/googlehealth."+x+".readonly");
function cookie(req,name){return (req.headers.get("cookie")||"").split(/; */).find(c=>c.startsWith(name+"="))?.slice(name.length+1)||""}
function rideSecrets(env){return {GOOGLE_CLIENT_SECRET:"rides-v1:"+env.GOOGLE_CLIENT_SECRET}}
async function routeToken(env,fields){
 const res=await fetch("https://oauth2.googleapis.com/token",{method:"POST",redirect:"manual",signal:AbortSignal.timeout(10000),body:new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID,client_secret:env.GOOGLE_CLIENT_SECRET,...fields})});
 if(!res.ok)throw Error("Authorization failed");
 const data=await res.json();
 if(!data.access_token||!scopes.every(x=>data.scope?.split(" ").includes(x)))throw Error("Missing permission");
 return data
}
async function rideAuth(req,env,reply){
 const u=new URL(req.url), secrets=rideSecrets(env);
 const secure="; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=";
 if(u.pathname==="/connect-routes"){
 const state=crypto.randomUUID(), verifier=crypto.randomUUID()+crypto.randomUUID();
 const digest=await crypto.subtle.digest("SHA-256",enc.encode(verifier));
 const challenge=btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+","-").replaceAll("/","_").replaceAll("=","");
 const params=new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID,redirect_uri:callback,response_type:"code",scope:scopes.join(" "),access_type:"offline",prompt:"consent select_account",state,code_challenge:challenge,code_challenge_method:"S256"});
 return reply(null,302,{Location:"https://accounts.google.com/o/oauth2/v2/auth?"+params,"Set-Cookie":"__Host-ride-state="+await seal(secrets,{state,verifier})+secure+600})
 }
 try{
 const auth=await unseal(secrets,cookie(req,"__Host-ride-state"));
 if(!auth.state||auth.state!==u.searchParams.get("state")||!u.searchParams.get("code"))throw Error();
 const data=await routeToken(env,{grant_type:"authorization_code",redirect_uri:callback,code:u.searchParams.get("code"),code_verifier:auth.verifier});
 if(!data.refresh_token)throw Error();
 const token=await seal(secrets,{refresh:data.refresh_token},180*day);
 return reply(null,303,{Location:"/routes","Set-Cookie":"__Host-rides="+token+secure+15552000})
 }catch{return reply(null,303,{Location:"/routes?consent=retry"})}
}
async function rideAccess(req,env){
 const data=await unseal(rideSecrets(env),cookie(req,"__Host-rides"));
 if(!data.refresh)throw Error();
 return (await routeToken(env,{grant_type:"refresh_token",refresh_token:data.refresh})).access_token;
}


const exerciseRoot="https://health.googleapis.com/v4/users/me/dataTypes/exercise/dataPoints";
async function rideList(token,start,end,page){
 const url=new URL(exerciseRoot);
 url.searchParams.set("filter",'exercise.interval.civil_start_time >= "'+start+'" AND exercise.interval.civil_start_time < "'+end+'"');
 url.searchParams.set("fields","nextPageToken,dataPoints(name,exercise(exerciseType,interval(startTime,endTime),exerciseMetadata(hasGps)))");
 url.searchParams.set("pageSize","100");
 const rides=[];
 for(let i=0;i<6;i++){
  if(page)url.searchParams.set("pageToken",page);
  const r=await fetch(url,{headers:{Authorization:"Bearer "+token},redirect:"manual",signal:AbortSignal.timeout(15000)});
  if(!r.ok)throw Error();
  const data=await r.json();
  for(const p of data.dataPoints||[]){
   const e=p.exercise;
   if(!e||!/BIK|CYCL/.test(e.exerciseType)||/INDOOR|STATIONARY|SPIN/.test(e.exerciseType))continue;
   const id=p.name?.split("/").pop(),start=Date.parse(e.interval?.startTime),end=Date.parse(e.interval?.endTime);
   if(id&&Number.isFinite(start))rides.push({id,start,end,gps:!!e.exerciseMetadata?.hasGps})
  }
  page=data.nextPageToken;
  if(!page)break;
 }
 return {rides,page}
}
async function rideTrack(token,id){
 const res=await fetch(exerciseRoot+"/"+encodeURIComponent(id)+":exportExerciseTcx?alt=media",{headers:{Authorization:"Bearer "+token},redirect:"manual",signal:AbortSignal.timeout(22000)});
 if(!res.ok)return {error:res.status===403?"Google denied this track.":"Google could not export this track ("+res.status+")."};
 const xml=await res.text(),points=[];
 for(const m of xml.matchAll(/<(?:\w+:)?Trackpoint\b[^>]*>([\s\S]*?)<\/(?:\w+:)?Trackpoint>/g)){
  const a=m[1],lat=Number(/<[^<>]*?LatitudeDegrees>([^<]+)/.exec(a)?.[1]),lon=Number(/<[^<>]*?LongitudeDegrees>([^<]+)/.exec(a)?.[1]),t=Date.parse(/<(?:\w+:)?Time>([^<]+)/.exec(a)?.[1]);
  if(Math.abs(lat)<=90&&Math.abs(lon)<=180&&(lat||lon)&&Number.isFinite(t))points.push([lat,lon,t]);
 }
 if(points.length<2)return {error:"No usable GPS points in this recording."};
 let hourly=null,grid;
 const date=t=>new Date(t).toISOString().slice(0,10);
 try{
  const mid=points[Math.floor(points.length/2)],a=points[0][2],b=points.at(-1)[2];
  grid=[mid[0].toFixed(1),mid[1].toFixed(1)];
  if(b-a>7*day)throw Error();
  const params=new URLSearchParams({latitude:grid[0],longitude:grid[1],start_date:date(a-3600000),end_date:date(b+3600000),hourly:"temperature_2m,precipitation,wind_speed_10m,wind_direction_10m",timezone:"GMT",timeformat:"unixtime"});
  const api=b>Date.now()-3*day?"api":"historical-forecast-api";
  const weather=await fetch("https://"+api+".open-meteo.com/v1/forecast?"+params,{redirect:"manual",signal:AbortSignal.timeout(9500)});
  if(weather.ok)hourly=(await weather.json()).hourly;
 }catch{}
 return {points,hourly}
}

function ridePage(nonce,today){return String.raw`<!doctype html><html lang="en"><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Routes & Weather · Cycle Signals</title>
<style>
*{box-sizing:border-box}body{margin:auto;padding:0 4vw 45px;max-width:1420px;font:15px/1.55 system-ui;color:#17212b}nav,header,.row,.controls{display:flex;align-items:center;gap:16px;flex-wrap:wrap}nav,header,.row{justify-content:space-between}nav{padding:20px 0;border-bottom:1px solid #dde3e5}a{color:inherit;text-underline-offset:4px}nav a{text-decoration:none;font-weight:600}h1,h2{font:normal clamp(34px,4vw,56px)/1.15 Georgia;margin:0;letter-spacing:-.035em}header{margin:36px 0 20px}h2{font-size:29px;margin-bottom:8px}button,input,select{font:inherit;max-width:100%;padding:8px 13px;border:1px solid #cad2d4;border-radius:20px;background:white;color:inherit}button,select{cursor:pointer}button:hover{background:#ecf6f3}.controls{gap:10px}.controls select{min-width:200px}small,p,footer,#readout{color:#51616a}main{display:grid;grid-template-columns:1.65fr 1fr;gap:4vw;margin:22px 0}aside{padding:12px 0}figure{margin:0;min-width:0}svg{display:block;width:100%;background:#f5f8f7;border-radius:14px}#scrub{width:100%;padding:0;accent-color:#007865;margin:18px 0 6px}#stats{display:grid;grid-template-columns:1fr 1fr;border-top:1px solid #dfe5e7;margin-top:22px}#stats div{padding:12px 0;border-bottom:1px solid #dfe5e7}strong{font-size:23px;display:block;font-weight:600;letter-spacing:-.03em}#wind{font:23px/1.35 Georgia;color:#142b31}footer{border-top:1px solid #dfe5e7;padding-top:16px;font-size:13px}#msg{font-size:14px}#key{font-size:13px;margin:12px 0}i{display:inline-block;width:11px;height:11px;border-radius:50%;margin:0 5px 0 10px}i:first-child{margin-left:0}[hidden]{display:none!important}
@media(max-width:800px){main{grid-template-columns:1fr;gap:10px}.controls{width:100%}header{margin-top:24px}.controls select{width:100%}body{font-size:14px}#key{font-size:12px}}
.csTabs{display:flex;justify-content:center;gap:3px;align-items:center;width:max-content;max-width:100%;margin:16px auto 8px;padding:4px;border:1px solid #d8dedf;background:#f4f6f6;border-radius:32px}.csTabs a{display:block;text-decoration:none;font:600 clamp(12px,1.35vw,15px)/1.4 system-ui;padding:10px clamp(10px,2vw,24px);border-radius:30px;color:#273133!important}.csTabs a[aria-current]{background:#142327;color:white!important}.subnav{display:flex;gap:18px;flex-wrap:wrap;border-bottom:1px solid #dbe2e4;margin:0 0 18px}.subnav button{border:none;border-radius:0;padding:10px 0;border-bottom:3px solid transparent;color:#53606a}.subnav [aria-pressed=true]{color:#11252c;border-color:#007865;font-weight:650}.duo{display:grid;grid-template-columns:1.3fr 1fr;gap:4vw;margin:22px 0}#conditions .duo{grid-template-columns:1fr 1fr}canvas{width:100%;display:block;border-radius:12px;touch-action:pan-y}.ramp{flex:1;height:9px;background:linear-gradient(90deg,#bce9dc,#007963,#063630)}#lab{margin-bottom:26px}#lab section{margin-top:28px}#grouping{margin:18px 0}#progress{font-size:14px;color:#50616a}#group{max-width:100%}#lab strong{font:36px/1.3 Georgia}#lab small{display:block}#lab h3{font-size:17px}.matrix{display:grid;grid-template-columns:1.15fr repeat(3,1fr);gap:4px;align-items:stretch}.matrix>*{padding:10px 2px;text-align:center;align-content:center;font-size:13px}.matrix button{border:0;border-radius:6px;min-height:74px;font-weight:650}.matrix button small{color:inherit;font-weight:400}.matrix button:hover{outline:2px solid #162636}.matrix span:first-child{text-align:left}#examples button{margin:3px;font-size:13px}#prediction{padding:26px;background:#eef6f3;border-radius:14px}#prediction strong{font-size:48px}#lab details{border-top:1px solid #dbe2e4;padding:15px 0}summary{cursor:pointer}#rest{width:115px} @media(max-width:800px){.duo,#conditions .duo{grid-template-columns:1fr}.subnav{gap:4px 14px;font-size:14px}.matrix>*{font-size:12px}}header button[aria-pressed=true]{background:#15262c;color:white}#progress{padding:6px 0}#views button[aria-pressed=true]{background:none}.street{position:relative;isolation:isolate;overflow:hidden;width:100%;height:clamp(350px,52vh,620px);border-radius:15px;background:#eaf0ef;box-shadow:0 0 0 1px #17212b18}.street canvas,.street .tiles{width:100%;height:100%;position:absolute;inset:0}.street canvas{cursor:grab;touch-action:none;outline-offset:-4px}.tiles{filter:saturate(.58) brightness(1.035);opacity:.86;pointer-events:none}.tiles img{position:absolute;width:256px;height:256px;max-width:none}.mapKeys,.scale,.credit,.notice{position:absolute;background:#ffffffeb;color:#142927}.mapKeys{left:12px;top:12px;border-radius:9px;display:grid;box-shadow:0 1px 7px #10293330}.mapKeys button{border:0;border-radius:9px;padding:5px 9px;font:600 21px system-ui;background:transparent}.mapKeys button:hover{background:#e0eee9}.mapKeys .fit{font-size:13px;padding:10px 6px}.scale,.credit,.notice{font:11px/1.5 system-ui;padding:2px 4px}.credit{bottom:0;right:0}.scale{bottom:8px;left:10px;border-bottom:2px solid;text-align:center;white-space:nowrap}.notice{top:12px;right:12px}.level{position:absolute;clip-path:inset(100%)}#map .duo{grid-template-columns:minmax(0,2fr) minmax(225px,1fr)}@media(max-width:800px){#map .duo{grid-template-columns:1fr}.street{height:420px;max-height:65vh}}</style>
${edition(today)}<div id="folio" class="folio"></div>
<div class="print" id="cover" hidden>
<div><b id="estimateTime"></b><small id="estimateLabel"></small></div>
<svg class="dial" viewBox="0 0 400 320" aria-hidden="true"><defs><pattern id="grid" width="57" height="46" patternTransform="rotate(-22)" patternUnits="userSpaceOnUse"><rect width="57" height="46" fill="#fff5e1"/><path d="M0 0H57V46H0ZM14 0V46M28 0V23M0 23H57L34 46" fill="none" stroke="#181714" stroke-width=".7"/></pattern><clipPath id="disc"><circle cx="200" cy="210" r="199"/></clipPath></defs><g clip-path="url(#disc)"><rect width="400" height="320" fill="url(#grid)"/><path d="M0 240Q80 125 130 207T230 183T320 141T420 90" fill="none" stroke="#181714" stroke-width="13"/></g></svg>
<svg class="track" viewBox="0 0 1200 390" fill="none" stroke-width="15" aria-hidden="true"><path stroke="#42e878" d="M0 328H858Q1085 328 1104 0"/><path stroke="#ffd34e" d="M0 350H858Q1107 350 1126 0"/><path stroke="#ff6268" d="M0 372H858Q1129 372 1148 0"/></svg>
</div><div id="strips" aria-label="Recent rides, oldest to newest"></div>
<div class="print" id="weatherDial" hidden><div><b id="windValue"></b><h2 id="windType"></h2></div><div id="windArt"></div></div>

<header><h1>On the bike</h1><div class="controls"><button id="recent" aria-pressed="true">Last 90 days</button><button id="long" aria-pressed="false">Since May 2026</button><input type="month" aria-label="Choose a month" id="month" max="MONTH" min="2000-01"></div></header>
<div class="subnav" id="views"><button data-view="ride" aria-pressed="true">Single ride</button><button data-view="map">Route heatmap</button><button data-view="conditions">Weather &amp; sleep</button><button data-view="plan">Ride planner</button></div>
<div id="lab" hidden>
<div class="row"><span id="progress" role="status"></span><button id="retry" hidden>Retry missing rides</button></div>
<div id="grouping" class="controls"><label for="group">Compare rides</label><select id="group"></select></div>
<section id="map" hidden><div class="duo"><figure><div class="street"><div class="tiles" aria-hidden="true"></div><canvas id="atlas" role="img" tabindex="0" aria-label="Frequency of cycling routes on a street map. Drag or use arrow keys to pan. Plus and minus zoom."></canvas><div class="mapKeys"><button class="plus" aria-label="Zoom in">+</button><button class="minus" aria-label="Zoom out">−</button><button class="fit" aria-label="Fit to rides">Fit</button></div><span class="scale"></span><span class="level" aria-live="polite"></span><span class="notice" hidden>Some streets unavailable</span><a class="credit" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© OpenStreetMap contributors</a></div><div class="row"><small>Fewer rides</small><span class="ramp" style="background:linear-gradient(90deg,#ff6268,#ffd34e,#42e878)"></span><small>More rides</small></div><p id="hover">Move over a route to see how many rides crossed that area.</p></figure><aside><h2>Where you ride most</h2><div id="freq"></div><p>Each ride counts once per square, even at a long red light. Select a route above to zoom in. North is up.</p><label>Grid size <select id="cell"><option value="80">80 m</option><option value="160" selected>160 m</option><option value="320">320 m</option></select></label></aside></div></section>
<section id="conditions" hidden><h2>What changes your ride time?</h2><p id="compare"></p><div class="duo"><div><h3>Wind and precipitation</h3><div id="weatherGrid"></div></div><div><h3>Sleep and temperature</h3><div id="sleepGrid"></div></div></div><p>Each cell shows the median difference from that route’s usual time and the number of rides. Teal is quicker, orange is slower. A dash means no observations. Select a cell to see its rides.</p><div id="examples"></div><p id="coverage"></p></section>
<section id="plan" hidden><div class="duo"><div><h2>When should I leave?</h2><p id="planInfo"></p><label>Departure in London <select id="departure"></select></label><p><label>Sleep before the ride (hours) <input id="rest" type="number" min="0" max="16" step=".25" placeholder="Unknown"></label></p><p id="forecast"></p></div><div id="prediction"></div></div></section>
<details><summary>How the comparisons work</summary><p>Routes are grouped in the same direction using nearby starts and finishes, similar distances and three points along the track. Rides shorter than 1 km and incomplete tracks stay on the map only. Ride time includes stops between the first and last GPS points. Comparisons use routes with at least three rides. Sleep comes from the main sleep ending before the ride on the same London date. Missing sleep stays unknown.</p><p>Wind is the component along your start-to-finish direction at mid-ride. Below −3 km/h is a tailwind, above 3 km/h is a headwind. Wet means at least 0.1 mm estimated during the ride. These are associations. Traffic, effort and stops can change the result.</p><p>The planner compares a route median with a regularised linear model using wind, precipitation, temperature and sleep. It tests each ride against earlier rides only, starting after eight complete examples. It uses the model only if it wins on at least five test cases in aggregate and all inputs are available. Historical tests use estimated past weather, so live forecast errors can add uncertainty.</p></details>
</div><div id="single"><div class="row"><div class="controls"><select id="rides" aria-label="Choose a ride"></select><button id="prev">Earlier</button><button id="next">Later</button></div><small id="count"></small></div>
<p role="status" id="msg">Finding rides…</p>
<main id="detail" hidden><figure>
<div class="street"><div class="tiles" aria-hidden="true"></div><canvas id="journey" role="img" tabindex="0" aria-label="Cycling route and wind direction on a street map. Drag or use arrow keys to pan. Plus and minus zoom."></canvas><div class="mapKeys"><button class="plus" aria-label="Zoom in">+</button><button class="minus" aria-label="Zoom out">−</button><button class="fit" aria-label="Fit to rides">Fit</button></div><span class="scale"></span><span class="level" aria-live="polite"></span><span class="notice" hidden>Some streets unavailable</span><a class="credit" href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">© OpenStreetMap contributors</a></div>
<input type="range" id="scrub" min="0" value="0" aria-label="Explore the ride"><div id="readout"></div>
<div id="key"><i style="background:#ff6268"></i>Headwind <i style="background:#ffd34e"></i>Crosswind <i style="background:#42e878"></i>Tailwind <i style="background:#adb4bc"></i>Unknown</div></figure>
<aside><div class="print" style="display:block"><b style="font-size:clamp(54px,7vw,114px)" id="rideKm"></b><small>Recorded distance</small></div><h2 id="date"></h2><small id="time"></small><div id="stats"></div><p id="wind"></p><p id="note"></p></aside></main>
</div><footer>Times in London. Distance follows the recorded GPS track and skips gaps over two minutes. Weather estimates from <a href="https://open-meteo.com/" rel="noreferrer">Open-Meteo</a> use the ride midpoint rounded to 0.1° and the ride dates. OpenStreetMap receives tile requests for the visible area. Your GPS trace is drawn in this browser. Wind estimates use the direction you rode and exclude local shelter.</footer>
<script nonce="NONCE">
function editionView(x){
 const page=x==="overview"?0:x==="plan"||x==="conditions"?3:1;
 document.title=["Overview","Rides","Sleep","Weather"][page]+" · Cycle Signals";
 document.body.dataset.edition=["overview","rides","sleep","weather"][page];
 document.querySelectorAll(".press div a").forEach((a,i)=>i===page?a.setAttribute("aria-current","page"):a.removeAttribute("aria-current"));
 $("folio").textContent=["01 / Overview","02 / Rides","","04 / Weather"][page];
 document.querySelector("h1").textContent=["Ride planner","Ride atlas","","Wind report"][page];
 $("cover").hidden=page!==0;
 $("weatherDial").hidden=page!==3||x==="conditions";
 $("strips").hidden=page!==0;
 if(page===0||page===3)resetArt();
}
function resetArt(){
 $("estimateTime").textContent="—";
 $("estimateLabel").textContent="Select a repeated route";
 $("strips").replaceChildren();
 $("windValue").textContent="—";
 $("windType").textContent="Forecast";
 $("windArt").replaceChildren();
}
function plot(values,color){
 const good=values.filter(Number.isFinite);
 if(!good.length)return "";
 const lo=Math.min(...good),span=Math.max(1,Math.max(...good)-lo);
 let d="",dots="";
 values.forEach((v,i)=>{
  if(!Number.isFinite(v))return;
  const x=5+290*i/Math.max(1,values.length-1),y=55-48*(v-lo)/span;
  d+=(Number.isFinite(values[i-1])?"L":"M")+x+" "+y;
  dots+='<circle cx="'+x+'" cy="'+y+'" r="2.5"/>';
 });
 return '<svg viewBox="0 0 300 62" fill="'+color+'"><path stroke="'+color+'" stroke-width="2" fill="none" d="'+d+'"/>'+dots+'</svg>';
}
function coverData(data,v,use,t){
 $("estimateTime").textContent=Math.round(v)+" min";
 $("estimateLabel").textContent=(use?"Estimated ride":"Typical ride")+(t?" · Leave "+clock(t)+" → "+clock(t+60000*Math.round(v)):"");
 $("strips").title="Latest value and up to ten recent rides";
 $("strips").innerHTML=[["Ride · min","min","var(--bike)"],["Headwind · km/h","wind","var(--air)"],["Sleep · h","rest","var(--rest)"]].map(([label,k,c])=>{
  const series=data.slice(-10).map(r=>r[k]);
  return "<div>"+label+"<br>"+(Number.isFinite(series.at(-1))?series.at(-1).toFixed(1):"—")+(plot(series,c)||" No data")+"</div>";
 }).join("");
}
function compass(wind,wd,angle,h,j){
 if(!Number.isFinite(wind)){
   $("windValue").textContent="—";$("windType").textContent="Wind unavailable";$("windArt").replaceChildren();return;
 }
 $("windValue").textContent=Math.abs(Math.round(wind))+" km/h";
 $("windType").textContent=Math.abs(wind)<1?"Cross / calm":wind>0?"Headwind":"Tailwind";
 const ticks=Array.from({length:72},(_,i)=>'<path transform="rotate('+i*5+')" d="M0 -89V-'+(i%6?86:80)+'"/>').join("");
 const arrow=(direction,col,len)=>'<g transform="rotate('+direction+')" stroke="'+col+'" fill="'+col+'"><path stroke-width="3" d="M0 50V-'+len+'"/><path d="M0 -'+(len+8)+'l-5 12h10Z"/></g>';
 const speeds=h.wind_speed_10m.slice(j,j+7);
 $("windArt").innerHTML='<svg viewBox="-145 -112 290 224" stroke="var(--air)" fill="none"><circle r="90"/>'+ticks+'<g stroke="none" fill="var(--ink)" text-anchor="middle" font-size="10"><text y="-96">N</text><text y="104">S</text><text x="-100" y="4">W</text><text x="100" y="4">E</text></g>'+arrow(angle*180/Math.PI,"#fff5e1",69)+arrow(wd+180,"#ffd34e",54)+'</svg><small>Ivory · ride &nbsp; Yellow · wind flow</small>'+plot(speeds,"var(--air)")+'<small>Wind km/h · '+clock(h.time[j]*1000)+' – '+clock(h.time[j+speeds.length-1]*1000)+'</small>';
}

const $=id=>document.getElementById(id),fmt=(t,opts)=>new Date(t).toLocaleString("en-GB",{timeZone:"Europe/London",...opts}),clock=t=>fmt(t,{hour:"2-digit",minute:"2-digit"}),day=t=>fmt(t,{weekday:"short",day:"numeric",month:"short"});
let list=[],seq=0;
let longRange=false,listing=false;
function periods(){
 if(!longRange)return [$("month").value];
 const months=[];for(let k=0;k<120;k++){let m=new Date(Date.UTC(2026,4+k,1)).toISOString().slice(0,7);if(m>$("month").max)break;months.push(m)}
 return months
}
async function chunks(fn){
 const data=periods(),result=[];let pos=0;
 async function step(){while(pos<data.length){const i=pos++;result[i]=await fn(data[i])}}
 await Promise.all([step(),step()]);return result
}
let view="ride",run=0,rows=[],groups=[],sleepData={},busy=false,active="",fail=0,ready=false,weatherSeq=0;
const tracks=new Map(),median=a=>{let v=[...a].sort((a,b)=>a-b);return (v[Math.floor((v.length-1)/2)]+v[Math.floor(v.length/2)])/2},civil=t=>new Date(t).toLocaleDateString("sv-SE",{timeZone:"Europe/London"}),km=(a,b)=>111.195*Math.hypot(a[0]-b[0],(a[1]-b[1])*Math.cos(a[0]*Math.PI/180));
function analyse(r,d){
 const p=d.points,h=d.hourly,a=p[0],b=p.at(-1),start=a[2],end=b[2],min=(end-start)/60000;
 const points=[a],dist=[0];let length=0,gap=0;
 for(let i=1;i<p.length;i++){
  const dt=p[i][2]-p[i-1][2],k=km(p[i],p[i-1]);
  if(dt>120000||dt<=0||k>dt/3600000*110){gap+=Math.max(dt,0);continue}
  length+=k;if(length-dist.at(-1)>.03){dist.push(length);points.push(p[i])}
 }
 const line=[a,...[.25,.5,.75].map(f=>points[dist.findIndex(v=>v>=length*f)]||b),b];
 const j=h?.time.indexOf(Math.round((start+end)/7200000)*3600),temp=h?.temperature_2m[j]??null,ws=h?.wind_speed_10m[j],wd=h?.wind_direction_10m[j];
 const angle=Math.atan2((b[1]-a[1])*Math.cos(a[0]*Math.PI/180),b[0]-a[0]),wind=ws==null||wd==null||km(a,b)<.3?null:ws*Math.cos(wd*Math.PI/180-angle);
 let mm=0;for(let u=Math.floor(start/3600000)*3600000;u<end;u+=3600000){const m=h?.precipitation[h.time.indexOf(u/1000+3600)];if(m==null){mm=null;break}mm+=m*(Math.min(end,u+3600000)-Math.max(start,u))/3600000}
 const s=sleepData[civil(start)],rest=s&&s[1]<=start?s[0]/60:null;
 return {r,points,line,length,min,start,angle,wind,mm,temp,rest,ok:length>=1&&min>2&&min<240&&gap<.1*(end-start)&&length/min*60<65}
}
function resetLab(){
 run++;weatherSeq++;$("grouping").hidden=true;rows=[];groups=[];active="";busy=false;ready=false;fail=0;sleepData={};$("group").replaceChildren();$("retry").hidden=true;$("progress").textContent="Finding rides…";for(const x of ["map","conditions","plan"])$(x).hidden=true;
}
function changeView(x){
 editionView(x);
 view=x==="overview"?"plan":x; x=view;for(const b of $("views").children)b.setAttribute("aria-pressed",b.dataset.view===x);
 $("single").hidden=x!=="ride";$("lab").hidden=x==="ride";
 if(x!=="ride"&&!listing&&list.length){if(!busy&&!ready)loadLab();else if(ready)renderLab()}
}
for(const b of $("views").children)b.onclick=()=>{const key=b.dataset.view;if(location.hash==="#"+key)changeView(key);else location.hash=key};
$("retry").onclick=()=>{resetLab();loadLab()};
async function loadLab(){
 const id=++run,month=$("month").value;busy=true;
 const todo=list.filter(r=>!tracks.has(r.id));let done=list.length-todo.length;
 const status=()=>{$("progress").textContent="Reading tracks · "+done+" / "+list.length+" rides";};
 status();
 const sleeps=chunks(m=>api({month:m,sleep:true}).then(d=>d.sleep).catch(()=>({}))).then(ds=>Object.assign({},...ds));
 async function work(){
  while(todo.length&&id===run){
   const part=todo.splice(0,3);
   try{const d=await api({ids:part.map(r=>r.id)});d.batch.forEach((v,i)=>{if(v?.points)tracks.set(part[i].id,v)})}catch{}
   if(id!==run)return;done+=part.length;status()
  }
 }
 const [nights]=await Promise.all([sleeps,work(),work(),work()]);if(id!==run)return;
 const missing=list.filter(r=>!tracks.has(r.id));
 if(missing.length){
  $("progress").textContent="Retrying "+missing.length+" missing tracks…";
  todo.push(...missing);done=list.length-missing.length;
  await Promise.all([work(),work()]);if(id!==run)return
 }
 sleepData=nights||{};rows=list.filter(r=>tracks.has(r.id)).map(r=>analyse(r,tracks.get(r.id))).sort((a,b)=>a.start-b.start);
 $("grouping").hidden=!rows.length;fail=list.length-rows.length;busy=false;ready=true;$("retry").hidden=!fail&&Object.keys(sleepData).length>0;
 for(const a of rows.filter(x=>x.ok)){
  let g=groups.find(g=>{const b=g.rides[0];return Math.abs(a.length/b.length-1)<.2&&a.line.every((p,i)=>km(p,b.line[i])<((i===0||i===4)?.65:1))});
  if(!g){g={rides:[]};groups.push(g)}g.rides.push(a);a.group=g
 }
 groups.sort((a,b)=>b.rides.length-a.rides.length);
 groups.forEach((g,i)=>{g.name="Route "+(i+1)+" · "+median(g.rides.map(x=>x.length)).toFixed(1)+" km "+["N","NE","E","SE","S","SW","W","NW"][(Math.round(g.rides[0].angle*4/Math.PI)+8)%8]+" · "+g.rides.length+" rides";g.base=median(g.rides.map(x=>x.min))});
 $("progress").textContent=rows.length+" tracks · "+groups.filter(g=>g.rides.length>=3).length+" repeated routes"+(fail?" · "+fail+" failed":"")+(Object.keys(sleepData).length?"":" · sleep unavailable");
 renderLab()
}
$("group").onchange=()=>{active=$("group").value;renderLab()};
function renderLab(){
 weatherSeq++;for(const x of ["map","conditions","plan"])$(x).hidden=x!==view||!rows.length;
 if(!rows.length||view==="ride")return;
 const opts=groups.filter(g=>view==="map"?g.rides.length>=2:g.rides.length>=3);
 if(view==="plan"&&active==="")active=opts.length?"0":"";
 if(!opts[+active])active="";
 $("group").replaceChildren();if(view!=="plan")$("group").add(new Option(view==="map"?"All tracks":"All repeated routes",""));opts.forEach((g,i)=>$("group").add(new Option(g.name,i)));$("group").value=active;
 const g=active===""?null:groups[+active];
 if(view==="map")atlas(g?.rides||rows);if(view==="conditions")conditions(g?.rides||opts.flatMap(x=>x.rides));if(view==="plan")planner(g)
}
$("cell").onchange=renderLab;
// The route, heat cells and map tiles share one Web Mercator viewport.
function mercator([lat,lon]){
 return [(lon+180)/360,(1-Math.asinh(Math.tan(Math.max(-85.0511,Math.min(85.0511,lat))*Math.PI/180))/Math.PI)/2]
}
function streetMap(id,coords,paint,hover){
 const canvas=$(id),box=canvas.parentElement,ctx=canvas.getContext("2d"),tiles=box.querySelector(".tiles"),badge=box.querySelector(".notice");
 if(canvas.dispose)canvas.dispose();
 let X=0,Y=0,z=12,w=0,h=0,frame,delay,drag,first=true,alive=true;
 let l=Infinity,r=-Infinity,t=Infinity,b=-Infinity;
 for(const p of coords){const [x,y]=mercator(p);l=Math.min(l,x);r=Math.max(r,x);t=Math.min(t,y);b=Math.max(b,y)}
 const scale=()=>256*2**z;
 function fit(){
  X=(l+r)/2;Y=(t+b)/2;
  z=Math.max(1,Math.min(17,Math.floor(Math.log2(Math.min((w-65)/Math.max(1e-9,r-l),(h-80)/Math.max(1e-9,b-t))/256))));
  render()
 }
 const project=p=>{const [x,y]=mercator(p);return [(x-X)*scale()+w/2,(y-Y)*scale()+h/2]};
 function fillTiles(){
  if(!alive||!box.clientWidth)return;
  const count=2**z,x0=X*scale()-w/2,y0=Y*scale()-h/2,keep=new Set();
  const existing=new Map([...tiles.children].map(im=>[im.dataset.key,im]));
  badge.hidden=true;
  for(let x=Math.floor(x0/256);x<(x0+w)/256;x++)for(let y=Math.max(0,Math.floor(y0/256));y<Math.min(count,(y0+h)/256);y++){
   const key=z+"/"+x+"/"+y;keep.add(key);
   let im=existing.get(key);
   if(!im){
    im=new Image();im.alt="";im.draggable=false;im.referrerPolicy="origin";im.dataset.key=key;
    im.onerror=()=>{if(im.isConnected){im.style.visibility="hidden";badge.hidden=false}};
    im.src="https://tile.openstreetmap.org/"+z+"/"+((x%count+count)%count)+"/"+y+".png";
    tiles.append(im)
   }
   if(im.style.visibility==="hidden")badge.hidden=false;
   im.style.left=(x*256-x0)+"px";im.style.top=(y*256-y0)+"px"
  }
  for(const [key,im] of existing)if(!keep.has(key))im.remove();
 }
 function redraw(){
  ctx.clearRect(0,0,w,h);paint(ctx,project);
 }
 function render(){
  const left=X*scale()-w/2,top=Y*scale()-h/2;
  for(const im of tiles.children){
   const [level,x,y]=im.dataset.key.split("/").map(Number),f=2**(z-level);
   im.style.left=(x*256*f-left)+"px";im.style.top=(y*256*f-top)+"px";im.style.width=im.style.height=(256*f+.25)+"px"
  }
  redraw();clearTimeout(delay);delay=setTimeout(fillTiles,100);
  box.querySelector(".level").textContent="Zoom "+z;
  const m=40075016.69/Math.cosh(Math.PI*(1-2*Y))/scale(),unit=10**Math.floor(Math.log10(90*m)),len=[5,2,1].find(v=>v*unit<=90*m)*unit;
  const bar=box.querySelector(".scale");bar.style.width=len/m+"px";bar.textContent=len>=1000?len/1000+" km":len+" m"
 }
 function resize(){
  if(!box.clientWidth||!alive)return;
  w=box.clientWidth;h=box.clientHeight;const ratio=Math.min(2,devicePixelRatio||1);
  canvas.width=w*ratio;canvas.height=h*ratio;ctx.setTransform(ratio,0,0,ratio,0,0);
  if(first){first=false;fit()}else render()
 }
 function zoom(d,x=w/2,y=h/2){
  const old=scale();z=Math.max(1,Math.min(19,z+d));X+=(x-w/2)*(1/old-1/scale());Y+=(y-h/2)*(1/old-1/scale());render()
 }
 box.querySelector(".plus").onclick=()=>zoom(1);box.querySelector(".minus").onclick=()=>zoom(-1);box.querySelector(".fit").onclick=fit;
 canvas.ondblclick=e=>zoom(1,e.offsetX,e.offsetY);
 canvas.onpointerdown=e=>{if(!e.isPrimary)return;canvas.setPointerCapture(e.pointerId);drag=[e.clientX,e.clientY,X,Y];canvas.style.cursor="grabbing"};
 canvas.onpointermove=e=>{
  if(drag&&e.isPrimary){X=drag[2]-(e.clientX-drag[0])/scale();Y=Math.max(0,Math.min(1,drag[3]-(e.clientY-drag[1])/scale()));cancelAnimationFrame(frame);frame=requestAnimationFrame(render)}
  if(hover){
   const x=X+(e.offsetX-w/2)/scale(),y=Y+(e.offsetY-h/2)/scale();
   hover(Math.atan(Math.sinh(Math.PI*(1-2*y)))*180/Math.PI,x*360-180)
  }
 };
 canvas.onlostpointercapture=()=>{drag=null;canvas.style.cursor="grab"};
 canvas.onkeydown=e=>{const move={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]}[e.key];
  if(move){e.preventDefault();X+=move[0]*90/scale();Y+=move[1]*90/scale();render()}else if(e.key==="+"||e.key==="=")zoom(1);else if(e.key==="-")zoom(-1);else if(e.key==="Home")fit()};
 const observer=new ResizeObserver(resize);observer.observe(box);
 canvas.dispose=()=>{alive=false;observer.disconnect();cancelAnimationFrame(frame);clearTimeout(delay)};resize();
 return p=>{const [x,y]=project(p);if(w&&(x<15||x>w-15||y<15||y>h-15)){[X,Y]=mercator(p);render()}else redraw()}
}

function atlas(data){
 const size=+$("cell").value,base=data[0].points[0],cells=new Map();
 let l=Infinity,r=-Infinity,t=Infinity,b=-Infinity;
 for(const row of data){
  const seen=new Set();
  for(const p of row.points){
   const x=Math.floor(111195*(p[1]-base[1])*Math.cos(base[0]*Math.PI/180)/size),y=Math.floor(111195*(base[0]-p[0])/size),key=x+","+y;
   if(seen.has(key))continue;seen.add(key);cells.set(key,(cells.get(key)||0)+1);l=Math.min(x,l);r=Math.max(x,r);t=Math.min(t,y);b=Math.max(y,b)
  }
 }
 const max=Math.max(...cells.values()),dy=size/111195,dx=dy/Math.cos(base[0]*Math.PI/180);
 const coord=(x,y)=>[base[0]-y*dy,base[1]+x*dx];
 const squares=[...cells].map(([key,n])=>{const [x,y]=key.split(",").map(Number);return [coord(x,y),coord(x+1,y+1),n]});
 streetMap("atlas",[coord(l,t),coord(r+1,b+1)],(pen,project)=>{
  for(const [a,b,n] of squares){
   const [x,y]=project(a),[u,v]=project(b),q=Math.sqrt(n/max);
   pen.fillStyle="hsla("+(4+135*q)+",87%,"+(57+3*q)+"%,"+(.38+.46*q)+")";
   pen.fillRect(x,y,Math.max(1.6,u-x),Math.max(1.6,v-y))
  }
 },(lat,lon)=>{
  const n=cells.get(Math.floor((lon-base[1])/dx)+","+Math.floor((base[0]-lat)/dy))||0;
  $("hover").textContent=n+" of "+data.length+" rides passed through this square."
 });
 $("freq").innerHTML="<strong>"+data.length+" rides</strong><p>Your busiest "+size+" m square appears on "+max+" rides ("+Math.round(max/data.length*100)+"%).</p>";
 $("hover").textContent="Move over a square to see its ride count.";

}
function conditions(data){
 $("examples").replaceChildren();
 function grid(id,cols,labels,fn){
  const el=$(id);el.className="matrix";el.replaceChildren();
  const label=v=>{const s=document.createElement("span");s.textContent=v;el.append(s)};
  label("");cols.forEach(label);
  labels.forEach((name,y)=>{label(name);cols.forEach((col,x)=>{
   const set=data.filter(a=>fn(a)===y*3+x),n=set.length;
   if(!n){label("—");return}
   const v=median(set.map(a=>a.min-a.group.base)),b=document.createElement("button");
   b.style.setProperty("background",Math.abs(v)<.05?"#574616":v<0?"#145339":"#762935","important");b.style.setProperty("color","#fff5e1","important");b.style.borderLeft="5px solid "+(Math.abs(v)<.05?"#ffd34e":v<0?"#42e878":"#ff6268");b.innerHTML=(v>0?"+":"")+v.toFixed(1)+" min<small>"+n+(n===1?" ride":" rides")+"</small>";b.title=name+" · "+col;
   b.onclick=()=>{$("examples").textContent=name+" · "+col+"  ";for(const a of set){const q=document.createElement("button");q.textContent=day(a.start)+" "+clock(a.start)+" · "+Math.round(a.min)+" min";q.onclick=()=>{changeView("ride");show(list.indexOf(a.r))};$("examples").append(q)}};el.append(b)
  })})
 }
 grid("weatherGrid",["Tailwind","Across / calm","Headwind"],["Dry","Wet"],a=>a.wind==null||a.mm==null?-1:(a.mm>=.1?3:0)+(a.wind < -3?0:a.wind>3?2:1));
 grid("sleepGrid",["< 6 h","6–8 h","8 h+"],["< 8°C","8–15°C","15°C+"],a=>a.temp==null||a.rest==null?-1:(a.temp<8?0:a.temp<15?3:6)+(a.rest<6?0:a.rest<8?1:2));
 $("coverage").textContent=data.filter(a=>a.rest!=null&&a.temp!=null).length+" of "+data.length+" comparable rides have both sleep and temperature.";
 const faster=data.filter(a=>a.wind!=null&&a.wind < -3),slower=data.filter(a=>a.wind>3),delta=s=>median(s.map(a=>a.min-a.group.base));
 $("compare").textContent=!data.length?"No route has three comparable rides in this period. Try the last 90 days.":Math.min(faster.length,slower.length)<3?"There are too few headwind or tailwind examples for a reliable comparison.":Math.abs(delta(slower)-delta(faster))<.05?"Headwind and tailwind rides had the same median time difference to the nearest tenth of a minute.":"After accounting for the route median, headwind rides ("+slower.length+") were "+Math.abs(delta(slower)-delta(faster)).toFixed(1)+" min "+(delta(slower)>delta(faster)?"slower":"quicker")+" than tailwind rides ("+faster.length+")."
}
function model(train,a){
 const features=r=>[r.wind/10,Math.min(r.mm,2),(r.temp-12)/8,r.rest-7];
 const avg=v=>v.reduce((s,n)=>s+n,0)/v.length,xx=train.map(features),mx=features(a).map((_,i)=>avg(xx.map(x=>x[i]))),my=avg(train.map(x=>x.min));
 const x=xx.map(row=>row.map((v,i)=>v-mx[i])),w=[0,0,0,0],res=train.map(r=>r.min-my);
 for(let k=0;k<30;k++)for(let i=0;i<4;i++){
  let sum=0,d=6;for(let j=0;j<x.length;j++){const u=x[j][i];sum+=u*(res[j]+u*w[i]);d+=u*u}
  for(let j=0;j<x.length;j++)res[j]-=x[j][i]*(sum/d-w[i]);w[i]=sum/d
 }
 return my+features(a).reduce((s,v,i)=>s+(v-mx[i])*w[i],0)
}
async function planner(g){
 resetArt();const version=weatherSeq;$("forecast").textContent="";$("departure").replaceChildren();$("rest").value="";$("prediction").textContent="";
 if(!g){$("planInfo").textContent="You need three rides along a similar route in the same direction.";return}
 const data=g.rides,full=data.filter(r=>[r.wind,r.mm,r.rest,r.temp].every(Number.isFinite)),err=[],normal=[];
 for(let i=8;i<full.length;i++){
  const a=full[i],base=median(data.filter(r=>r.start<a.start).map(r=>r.min));
  err.push(Math.abs(model(full.slice(0,i),a)-a.min));normal.push(Math.abs(base-a.min))
 }
 const mae=x=>x.reduce((s,v)=>s+v,0)/x.length,win=err.length>=5&&mae(err)<mae(normal);
 $("planInfo").textContent="Typical time "+Math.round(g.base)+" min · "+full.length+" rides with complete weather and sleep. "+(err.length>=5?"Average error over "+err.length+" later rides was "+mae(err).toFixed(1)+" min with weather and sleep versus "+mae(normal).toFixed(1)+" min for the route median.":"At least 13 complete examples are needed to test adjustments.");
 const ref=data.at(-1);let h;
 function estimate(){
  if(version!==weatherSeq)return;
  const j=+$("departure").value,t=h?.time[j]*1000,rest=$("rest").value===""?null:+$("rest").value,temp=h?.temperature_2m[j],ws=h?.wind_speed_10m[j],wd=h?.wind_direction_10m[j],rain=h?.precipitation[j+1];
  const wind=ws==null||wd==null||km(ref.line[0],ref.line[4])<.3?null:ws*Math.cos(wd*Math.PI/180-ref.angle),mm=rain==null?null:rain*g.base/60;
  const use=win&&[wind,temp,mm,rest].every(Number.isFinite)&&rest>=0&&rest<=16;
  const times=data.map(a=>a.min).sort((a,b)=>a-b),v=use?Math.min(times.at(-1),Math.max(times[0],model(full,{wind,temp,mm,rest}))):g.base;
  coverData(data,v,use,t);
  if(h&&Number.isFinite(t))compass(wind,wd,ref.angle,h,j);
  $("prediction").innerHTML=(use?"Weather and sleep estimate":"Usual ride time")+"<strong>"+Math.round(v)+" min</strong>"+(t?"Estimated arrival "+clock(t+60000*Math.round(v)):"")+"<p>Middle half of past rides · "+Math.round(times[Math.floor(times.length*.25)])+"–"+Math.round(times[Math.floor(times.length*.75)])+" min</p>"+(use?"":win?"Enter sleep and choose a departure with complete weather for an adjusted estimate.":"The route median is the best supported estimate so far.");
  $("forecast").textContent=!h?"Using your ride history while checking the forecast…":(temp==null?"":temp.toFixed(1)+"°C · ")+(wind==null?"Wind unavailable":Math.round(Math.abs(wind))+" km/h "+(wind>0?"against you":"behind you"))+(rain==null?"":" · "+rain.toFixed(1)+" mm next hour")
 }
 function preset(){const t=h.time[+$("departure").value]*1000,s=sleepData[civil(t)];$("rest").value=s&&s[1]<=t?(s[0]/60).toFixed(2):"";estimate()}
 $("rest").oninput=estimate;$("departure").onchange=null;estimate();
 try{
  const d=await api({forecast:ref.line[2].slice(0,2)});if(version!==weatherSeq)return;h=d.hourly;
  h.time.forEach((t,i)=>{if(t*1000>Date.now()&&i<h.time.length-1)$("departure").add(new Option(day(t*1000)+" · "+clock(t*1000),i))});if(!$("departure").length)throw Error();
  $("departure").onchange=preset;preset()
 }catch{if(version===weatherSeq){h=null;estimate();$("forecast").textContent="Forecast unavailable. Showing the route median."}}
}
async function api(body){
 const r=await fetch("/route-data",{method:"POST",redirect:"error",headers:{"X-Ride":"1","Content-Type":"application/json"},body:JSON.stringify(body)});
 if(r.status===403){location.reload();throw Error()}
 const d=await r.json();if(d.error)throw Error(d.error);return d
}
function message(m){$("msg").textContent=m;$("msg").hidden=!m}
async function find(){
 const s=++seq;resetArt();resetLab();list=[];$("rides").replaceChildren();$("count").textContent="";$("detail").hidden=true;message("Finding rides…");
 try{
 listing=true;$("recent").setAttribute("aria-pressed",!longRange&&!$("month").value);$("long").setAttribute("aria-pressed",longRange);
 let total=0;await chunks(async month=>{let page;do{
 const d=await api({month,page});if(seq!==s)return;
 total+=d.rides.length;list.push(...d.rides.filter(x=>x.gps));page=d.page
 }while(page)});if(seq!==s)return;listing=false;list=[...new Map(list.map(r=>[r.id,r])).values()];
 list.sort((a,b)=>b.start-a.start);
 $("count").textContent=list.length+" of "+total+" rides marked with GPS";
 list.forEach((r,i)=>$("rides").add(new Option(day(r.start)+" · "+clock(r.start),i)));
 if(list.length){show(0);if(view!=="ride")loadLab()}else $("progress").textContent="No GPS rides in this period. Choose a different month.",message($("progress").textContent)
 }catch(e){if(seq===s)$("progress").textContent="Ride list unavailable.",message("Couldn’t load rides. Try another month or reload.")}
}
async function show(i){
 if(!list[i])return;
 const s=++seq,r=list[i];$("rides").selectedIndex=i;$("prev").disabled=i===list.length-1;$("next").disabled=i===0;
 $("detail").hidden=true;message("Loading track and weather…");
 try{const d=tracks.get(r.id)||await api({id:r.id});tracks.set(r.id,d);if(seq!==s)return;draw(d.points,d.hourly);message("");$("detail").hidden=false}
 catch(e){if(seq===s)message(e.message||"Unable to load this ride.")}
}
function draw(p,h){
 const n=p.length,a=p[0][2],b=p[n-1][2],rad=Math.PI/180,k=111.195,scaleLon=k*Math.cos(p[0][0]*rad);
 const xy=p.map(([lat,lon])=>[(lon-p[0][1])*scaleLon,(p[0][0]-lat)*k]);
 const colors=["#adb4bc","#ff6268","#ffd34e","#42e878"],names=["Wind unavailable","Headwind","Crosswind","Tailwind"];
 const hours=new Map((h?.time||[]).map((ts,i)=>[ts*1000,i])),hour=3600000,index=ms=>hours.get(Math.round(ms/hour)*hour);
 const dist=[0],kinds=[0],parts=[0,0,0,0];let ref=0;
 for(let i=1;i<n;i++){
 const dt=p[i][2]-p[i-1][2],len=Math.hypot(xy[i][0]-xy[i-1][0],xy[i][1]-xy[i-1][1]);
 if(dt>120000||dt<=0||len>dt/3600000*110){dist.push(dist[i-1]);kinds.push(0);ref=i;continue}
 dist.push(dist[i-1]+len);
 while(ref<i-1&&dist[i]-dist[ref+1]>.045)ref++;
 const dx=xy[i][0]-xy[ref][0],dy=xy[i][1]-xy[ref][1],j=index(p[i][2]),dir=h?.wind_direction_10m[j],speed=h?.wind_speed_10m[j];
 const c=Math.cos(Math.atan2(dx,-dy)-dir*rad),kind=dir==null||speed==null||speed<1||!len?0:c>.5?1:c<-.5?3:2;
 kinds.push(kind);parts[kind]+=len;
 }
 let selected=0;
 const follow=streetMap("journey",p,(pen,project)=>{
  const pixels=p.map(project);
  pen.lineCap="round";pen.lineJoin="round";
  for(const halo of [true,false]){
   let previous=-1;
   for(let i=1;i<n;i++){
    if(dist[i]===dist[i-1]){if(previous!==-1)pen.stroke();previous=-1;continue}
    const kind=halo?0:kinds[i];
    if(kind!==previous){
     if(previous!==-1)pen.stroke();
     pen.beginPath();pen.moveTo(...pixels[i-1]);pen.lineWidth=halo?7:4;pen.strokeStyle=halo?"#090909":colors[kind];previous=kind
    }
    pen.lineTo(...pixels[i])
   }
   if(previous!==-1)pen.stroke()
  }
  for(const i of [0,n-1,selected]){
   pen.beginPath();pen.arc(...pixels[i],i===selected?6:4.5,0,2*Math.PI);pen.fillStyle=i===0&&selected!==0?"white":"#13263f";pen.fill();pen.lineWidth=2.5;pen.strokeStyle=i===0&&selected!==0?"#13263f":"white";pen.stroke()
  }
 });
 const km=dist[n-1],mins=Math.round((b-a)/60000);
 $("date").textContent=fmt(a,{weekday:"long",day:"numeric",month:"long"});$("time").textContent=clock(a)+" – "+clock(b)+" · "+mins+" min";
 const mid=index((a+b)/2),temp=h?.temperature_2m[mid],ws=h?.wind_speed_10m[mid],wd=h?.wind_direction_10m[mid],compass=["N","NE","E","SE","S","SW","W","NW"];
 let rain=0;for(let u=Math.floor(a/hour)*hour;u<b;u+=hour){const mm=h?.precipitation[hours.get(u+hour)];if(mm==null){rain=null;break}rain+=mm*(Math.min(b,u+hour)-Math.max(a,u))/hour}
 $("rideKm").textContent=km.toFixed(1)+" km";
 $("stats").innerHTML=[["GPS distance",km.toFixed(1)+" km"],["Elapsed speed",b>a?(km*3600000/(b-a)).toFixed(1)+" km/h":"—"],["Mid-ride temp",temp==null?"—":temp.toFixed(1)+"°C"],["Est. precipitation",rain==null?"—":rain.toFixed(1)+" mm"],["Wind from",wd==null?"—":compass[Math.round(wd/45)%8]],["Wind speed",ws==null?"—":Math.round(ws)+" km/h"]].map(([label,v])=>"<div><small>"+label+"</small><strong>"+v+"</strong></div>").join("");
 $("wind").textContent=km>parts[0]?"You rode into the wind for "+parts[1].toFixed(1)+" km and with it for "+parts[3].toFixed(1)+" km.":"Wind direction unavailable for this ride.";
 $("note").textContent=h?"Drag the slider to follow the route. Precipitation assumes a steady rate within each hour.":"Weather unavailable for this recording. You can still explore the route.";
 const slider=$("scrub");slider.max=n-1;slider.value=0;
 slider.oninput=()=>{const i=+slider.value;selected=i;follow(p[i]);$("readout").textContent=clock(p[i][2])+" · "+dist[i].toFixed(2)+" km · "+(i?names[kinds[i]]:"Start")};slider.oninput()
}
$("long").onclick=()=>{longRange=true;$("month").value="";find()};$("recent").onclick=()=>{longRange=false;$("month").value="";find()};$("month").onchange=()=>{longRange=false;find()};$("rides").onchange=()=>show($("rides").selectedIndex);$("prev").onclick=()=>show($("rides").selectedIndex+1);$("next").onclick=()=>show($("rides").selectedIndex-1);
function openEdition(){
 const key=location.hash.slice(1);
 changeView(["overview","plan","conditions","ride","map"].includes(key)?key:"ride");
 window.scrollTo(0,0);
}
window.addEventListener("hashchange",openEdition);
longRange=new URLSearchParams(location.search).get("history")==="may"||["#map","#plan","#conditions","#overview"].includes(location.hash);
openEdition();
find()</script></html>`.replace('NONCE',nonce).replace('MONTH',today.slice(0,7))}
export default {
  async fetch(request, env, ctx) {
    const nonce = crypto.randomUUID();
    const headers = {
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "default-src 'none'; img-src data: https://tile.openstreetmap.org; style-src 'unsafe-inline'; connect-src 'self'; script-src 'nonce-" + nonce + "'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer"
    };
    const reply = (body, status, extra = {}) => new Response(body, {status, headers: {...headers, ...extra}});
    const path = new URL(request.url).pathname;
    if (!["/", "/history", "/signals", "/connect-routes", "/route-callback", "/routes", "/route-data"].includes(path)) return reply("Not found", 404);
    const more = ["/history","/signals","/route-data"].includes(path);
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
    if(path.startsWith("/route")||path==="/connect-routes"){
      if(new URL(request.url).origin!==rideHost)return reply("Not found",404);
      if(path==="/connect-routes"||path==="/route-callback")return rideAuth(request,env,reply);
      let token;
      try{token=await rideAccess(request,env)}catch{return reply('<p><a href="/">Sleep &amp; Health</a> · Routes are disconnected. <a href="/connect-routes">Connect ride locations</a></p>',403,{"Content-Type":"text/html"})}
      if(path==="/routes")return reply(ridePage(nonce,today),200,{"Content-Type":"text/html; charset=utf-8"});
      if(request.headers.get("X-Ride")!=="1")return reply("Forbidden",403);
      const json=data=>reply(JSON.stringify(data),200,{"Content-Type":"application/json"});
      try{
       const payload=await request.json(),{id,month,page}=payload;
       const {ids,sleep,forecast}=payload;
       if(Array.isArray(ids)){
         if(ids.length>4||ids.some(x=>typeof x!=="string"||!/^[a-zA-Z0-9_+=.~-]{1,512}$/.test(x)||x==="."||x===".."))throw Error();
         return json({batch:await Promise.all(ids.map(async key=>{
           try{
             const d=await rideTrack(token,key);
             if(!d.points)return null;
             return d
           }catch{return null}
         }))})
       }
       if(forecast){
         const [lat,lon]=forecast;
         if(!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180)throw Error();
         const q=new URLSearchParams({latitude:lat.toFixed(1),longitude:lon.toFixed(1),hourly:"temperature_2m,precipitation,wind_speed_10m,wind_direction_10m",timeformat:"unixtime",forecast_days:"4"});
         const f=await fetch("https://api.open-meteo.com/v1/forecast?"+q,{redirect:"manual",signal:AbortSignal.timeout(9500)});
         if(!f.ok)throw Error();
         return json({hourly:(await f.json()).hourly})
       }

       if(id){
         if(typeof id!=="string"||id.length>512||!/^[a-zA-Z0-9_+=.~-]+$/.test(id)||id==="."||id==="..")throw Error();
         return json(await rideTrack(token,id))
       }
       if(page&&(typeof page!=="string"||page.length>12000))throw Error();
       if(month&&(!/^20\d\d-(0[1-9]|1[012])$/.test(month)||month>today.slice(0,7)))throw Error();
       const start=month?month+"-01":offset(-89);
       const end=month?new Date(Date.parse(start)+32*day).toISOString().slice(0,7)+"-01":offset(1);
       if(sleep){const d=await loadSleep(env,start,end,null,true);return json({sleep:Object.fromEntries(d.nights.map(([k,m])=>[k,[m,d.details[k].wakeTime]]))})}
       return json(await rideList(token,start,end,page))
      }catch{return json({error:"Ride data is unavailable. Try again shortly."})}
    }
    if(path==="/signals"){
      if(request.headers.get("X-Sleep-History")!=="1")return reply("Forbidden",403);
      let start,end,group;
      try{
        ({start,end,group="core"}=await request.json());
        if(typeof group!=="string"||group!=="core"&&!Object.hasOwn(bundles,group)||(["burn","beats"].includes(group)&&Date.parse(end)-Date.parse(start)>14*day))throw Error();
        const valid=k=>typeof k==="string" && k.length===10 && dayKey(civil(k).date)===k;
        if(!valid(start)||!valid(end)||start<"1900-01-01"||end>offset(1)||start>=end||Date.parse(end)-Date.parse(start)>90*day)throw Error();
      }catch{return reply("Invalid date range",400)}
      try{return reply(JSON.stringify(await (group==="core"?signals(env,start,end):getBundle(env,start,end,group))),200,{"Content-Type":"application/json"})}
      catch{return reply("Unavailable",502)}
    }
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