'use strict';
const API='https://horseracesbackend-production.up.railway.app';
const RTV='https://www.blandfordbloodstock.tech/data/rtv';
const MAX_RUNS=14;
const arr=v=>Array.isArray(v)?v.filter(x=>x&&typeof x==='object'):[];
const norm=v=>String(v??'').toUpperCase().replace(/\([A-Z]{2,3}\)/g,'').replace(/[^A-Z0-9 ]/g,'').replace(/\s+/g,' ').trim();
const track=v=>String(v??'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');
const code=v=>String(v??'').replace(/^0+/,'');
const num=v=>v===null||v===undefined||v===''||!Number.isFinite(Number(v))?null:Number(v);
const date=v=>String(v??'').slice(0,10);
const pick=(r,keys)=>Object.fromEntries(keys.filter(k=>r[k]!==undefined&&r[k]!==null&&r[k]!=='').map(k=>[k,r[k]]));
const sex=v=>({f:'female',filly:'female',mare:'female',m:'female',female:'female',c:'male',colt:'male',h:'male',horse:'male',g:'male',gelding:'male',male:'male'})[String(v??'').toLowerCase()];
const kind=v=>{const s=String(v??'').toLowerCase();return /foal/.test(s)?'foal':/yearling/.test(s)?'yearling':/two|2yo/.test(s)?'2yo':/brood|breeding/.test(s)?'breeding':/training/.test(s)?'hit':s;};
const saleName=v=>String(v??'').toLowerCase().replace(/\b(?:sales?|\d{4})\b/g,'').replace(/foals/g,'foal').replace(/\s+/g,' ').trim();
function combineSales(tf,lots,h){
 const result=[];
 for(const r of tf)if(code(r.horseCode)&&code(r.horseCode)===code(h.horseCode))result.push({sale:r.saleNameLong,year:date(r.saleDate).slice(0,4),date:r.saleDate,kind:kind(r.horseSaleTypeDescription),price:r.salePrice,currency:r.currencyCode,sources:['Timeform']});
 for(const r of lots){
  if(!h.sireName||!h.foalingDate||!sex(h.horseGender)||norm(r.sire)!==norm(h.sireName)||String(r.foaled??'').slice(0,4)!==date(h.foalingDate).slice(0,4)||sex(r.sex)!==sex(h.horseGender))continue;
  const item={sale:r.sale,year:String(r.year??''),kind:kind(r.type),price:r.price,currency:r.currency,status:r.status,lot:r.lot,vendor:r.vendor,buyer:r.buyer,sources:['Auction lots'],identity:'pedigree, year and sex match'};
  const matches=result.filter(s=>s.year===item.year&&saleName(s.sale)===saleName(item.sale)&&s.kind===item.kind&&num(s.price)!==null&&num(s.price)===num(item.price)&&String(s.currency).toUpperCase()===String(item.currency).toUpperCase());
  if(matches.length===1){Object.assign(matches[0],pick(item,['lot','status','vendor','buyer']));matches[0].sources=[...new Set([...matches[0].sources,'Auction lots'])];}else result.push(item);
 }
 return result.sort((a,b)=>a.year.localeCompare(b.year)||String(a.date??'').localeCompare(String(b.date??'')));
}
// Node 18+ built-in fetch; no browser credentials or arbitrary user URLs.
async function getJSON(url,signal){
 const timeout=AbortSignal.timeout(12000),combined=signal?AbortSignal.any([signal,timeout]):timeout;
 const res=await fetch(url,{signal:combined,redirect:'error',headers:{Accept:'application/json'}});
 if(!res.ok)throw new Error('HTTP '+res.status);
 // Cap response size to avoid unbounded upstream payloads.
 const reader=res.body.getReader();let total=0;const chunks=[];
 try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;if(total>32*1024*1024)throw new Error('Response too large');chunks.push(Buffer.from(value));}}finally{await reader.cancel().catch(()=>{});}
 return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
async function collectReportSources(data,{signal,fetchJSON=getJSON,now=new Date()}={}){
 const h=data.identity,name=norm(h.horseName),rawName=String(h.horseName??'').trim(),encoded=encodeURIComponent(rawName),hc=String(h.horseCode??'').padStart(12,'0');
 const coverage={},raw={};
 const urls={localResults:`${API}/api/APIData_Table2/horse?horseName=${encoded}&limit=200`,racingTV:`${API}/api/racingtv/${encodeURIComponent(rawName.toLowerCase())}`,entries:`${API}/api/RacesAndEntries/horse/${encoded}`,salesTimeform:`${API}/api/horse-sales?horseCode=${hc}`,liveIndex:`${RTV}/horses.json`,historicIndex:`${RTV}/history/horses.json`};
 if(h.damName)urls.salesAuction=`${API}/api/sales/dam/${encodeURIComponent(h.damName)}`;else coverage.salesAuction={status:'identity unavailable',count:0};
 async function safe(url){try{const v=await fetchJSON(url,signal);if(!v||typeof v!=='object'||Array.isArray(v))throw new Error('Invalid response');return v;}catch(err){if(signal?.aborted)throw err;return null;}}
 await Promise.all(Object.entries(urls).map(async([k,url])=>{const v=await safe(url);raw[k]=v||{};coverage[k]={status:v?'retrieved':'unavailable',count:0};}));
 function rows(k,field){const v=raw[k]?.[field];if(!Array.isArray(v)&&coverage[k]?.status==='retrieved')coverage[k].status='unexpected response';return arr(v);}
 const all=rows('localResults','data');
 const local=all.filter(r=>code(r.horseCode)?code(r.horseCode)===code(hc):h.foalingDate&&h.sireName&&h.damName&&date(r.foalingDate)===date(h.foalingDate)&&norm(r.sireName)===norm(h.sireName)&&norm(r.damName)===norm(h.damName));
 Object.assign(coverage.localResults,{count:local.length,excluded:all.length-local.length,truncated:Boolean(raw.localResults?.page?.hasMore)});
 const confirmed=[...local.map(r=>({date:date(r.meetingDate),course:r.courseName,position:r.positionOfficial})),...data.evidence].filter(r=>num(r.position)>0&&r.course&&r.date);
 const matchRun=(d,c)=>{const t=track(c);return Boolean(t&&confirmed.some(r=>r.date===d&&(t===track(r.course)||t.startsWith(track(r.course)+'-')||track(r.course).startsWith(t+'-'))));};
 const entriesRaw=rows('entries','data'),entriesMap=new Map();
 for(const r of entriesRaw){
  if(norm(r.Horse)!==name||!r.FixtureDate)continue;
  const d=new Date(String(r.FixtureDate).replace(/\s+/g,' ').trim()+' UTC');if(!Number.isFinite(+d)||d.toISOString().slice(0,10)<now.toISOString().slice(0,10))continue;
  const expectedAge=h.foalingDate&&/^\d{4}/.test(h.foalingDate)?d.getUTCFullYear()-Number(date(h.foalingDate).slice(0,4)):num(h.horseAge);
  if(expectedAge!==null&&num(r.Age)!==null&&num(r.Age)!==expectedAge)continue;
  if(sex(r.Sex)&&sex(h.horseGender)&&sex(r.Sex)!==sex(h.horseGender))continue;
  entriesMap.set(String(r.RaceID??[r.FixtureDate,r.RaceTime,r.RaceTitle].join('|')),pick(r,['RaceID','FixtureDate','FixtureTrack','RaceTime','RaceTitle','Distance','Entries','Rating','Weight','Trainer','Rider','AgeGroup','Prize','Going','Surface','RaceType','Status']));
 }
 const entries=[...entriesMap.values()];Object.assign(coverage.entries,{count:entries.length,excluded:entriesRaw.length-entries.length});
 const sales=combineSales(rows('salesTimeform','sales'),rows('salesAuction','lots'),h);
 coverage.salesTimeform.count=sales.filter(r=>r.sources.includes('Timeform')).length;coverage.salesAuction.count=sales.filter(r=>r.sources.includes('Auction lots')).length;
 const tvRaw=rows('racingTV','data'),tv=new Map();
 for(const r of tvRaw){
  const d=date(r.Date??r.Date_fromURL);if(norm(r.horseName)!==name||!matchRun(d,r.Track)||/^(nr|non[ -]?runner)$/i.test(String(r.Position)))continue;
  if(num(r.Age)!==null&&h.foalingDate&&/^\d{4}/.test(d)&&num(r.Age)!==Number(d.slice(0,4))-Number(date(h.foalingDate).slice(0,4)))continue;
  const keys=['Date','Track','RaceID','Position','Top Speed Value','Top Speed Pos','Stride Length Value','Stride Length Pos','Finishing Speed % Value','FSP Value','FSP %','0-20MPH Value','Avg Frequency Value','Avg Length Value','Total Time','OR',...Object.keys(r).filter(k=>/^\d+f (Time|Pos|Gap)$/.test(k)&&r[k]!=='-')];
  tv.set(String(r.RaceURL??[d,r.RaceID].join('|')),pick(r,keys));
 }
 Object.assign(coverage.racingTV,{count:tv.size,excluded:tvRaw.length-tv.size});
 const pointers=new Map();
 for(const [k,hist] of [['liveIndex',false],['historicIndex',true]]){
  const x=raw[k]?.[name];for(const r of arr(x)){
   if(!/^\d{4}-\d{2}-\d{2}$/.test(r.d)||!(/^[a-z0-9-]+$/).test(r.k)||typeof r.t!=='string'||!matchRun(r.d,r.k))continue;
   const key=[r.d,r.k,r.t].join('|');if(!pointers.has(key))pointers.set(key,{...r,hist});
  }
  coverage[k].count=[...pointers.values()].filter(r=>r.hist===hist).length;
 }
 const chosen=[...pointers.values()].sort((a,b)=>b.d.localeCompare(a.d)||b.t.localeCompare(a.t)).slice(0,MAX_RUNS);
 const urlFor=r=>`${RTV}/${r.hist?'history/':''}meetings/${r.d}_${r.k}.json`;
 const meetingUrls=[...new Set(chosen.map(urlFor))],meetings=new Map();
 for(let i=0;i<meetingUrls.length;i+=5)await Promise.all(meetingUrls.slice(i,i+5).map(async u=>meetings.set(u,await safe(u))));
 let historyPars={};if(chosen.some(r=>r.hist)){const p=await safe(`${RTV}/pars-history.json`);historyPars=p?.cells||{};coverage.historicalPars={status:p?'retrieved':'unavailable',count:0};}
 const runs=[];
 for(const r of chosen){
  const meeting=meetings.get(urlFor(r)),race=arr(meeting?.races).find(x=>x.time===r.t),field=arr(race?.runners),runner=field.find(x=>norm(x.horseKey??x.horse)===name);if(!race||!runner)continue;
  const metrics=pick(runner,['pos','splits','ranks','deltas','totalSeconds','fsp','topSpeed','z20','z30','sectionalSpeeds','finalSpeed','effGrade','finishPct','strideFt','strideFreq','slF','sfF','strideLength','rtvFreq','rtvLen','src','timePct','secPct','slPct','cadPct','ratings']);
  if(r.hist){if(num(runner.sl)!==null)metrics.strideLength={value:num(runner.sl)};if(num(runner.cad)!==null)metrics.strideFreq={value:num(runner.cad)};}
  let raceInfo=pick(race,['title','distance','distF','going','furlongs','earlyPace','raceFinishPct','par']);
  if(r.hist&&!raceInfo.par)for(const src of ['TPD','TF','McLloyd']){const cell=historyPars[`${src}|${r.k}|${race.type||'FLT'}|${race.distF}`];if(num(cell?.metrics?.fsp?.mean)!==null){raceInfo.par={fsp:cell.metrics.fsp.mean,n:cell.n,basis:src+' C&D history'};coverage.historicalPars.count++;break;}}
  const fieldMedianSplits=(Array.isArray(runner.splits)?runner.splits:[]).map((_,i)=>{const vals=field.map(x=>num(x.splits?.[i])).filter(v=>v!==null&&v>0).sort((a,b)=>a-b);return vals.length?+((vals[Math.floor((vals.length-1)/2)]+vals[Math.floor(vals.length/2)])/2).toFixed(2):null;});
  runs.push({date:r.d,course:r.k,time:r.t,history:r.hist,fieldSize:field.length,race:raceInfo,metrics,fieldMedianSplits});
 }
 coverage.sectionalsStrides={status:runs.length<chosen.length||['liveIndex','historicIndex'].some(k=>coverage[k].status==='unavailable')?'partial':'retrieved',count:runs.length,matchedIndexRuns:pointers.size,limit:MAX_RUNS};
 for(const v of Object.values(coverage))if(v.status==='retrieved'&&!v.count)v.status='no matched records';
 return {coverage,sales,entries,sectionalsStrides:runs,racingTV:[...tv.values()].slice(0,60),localResults:local.slice(0,60).map(r=>pick(r,['meetingDate','courseName','positionOfficial','distance','going','raceSurfaceName','raceClass','performanceRating','officialRating','racingPostRPR','timefigure','jockeyFullName','trainerFullName','prizeMoneyWon','numberOfRunners']))};
}
module.exports={collectReportSources,combineSales};
