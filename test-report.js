'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs');
const {prepare,render,narrative}=require('./horseCatalog');
const {collectReportSources}=require('./reportSources');
(async()=>{
 const p=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
 const responses=new Map(Object.values(p.sources).map(v=>[v.url,v.data]));
 for(const m of p.sectionalsAndStrides)responses.set(m.url,m.data);
 for(const hist of [false,true])responses.set('https://www.blandfordbloodstock.tech/data/rtv/'+(hist?'history/':'')+'horses.json',{AMBIENCE:p.sectionalRunIndex.filter(r=>r.hist===hist)});
 const h={horseCode:p.horseCode,horseName:p.horseName,damName:p.damName,sireName:'FRANKEL',foalingDate:'2024-02-16',horseGender:'f',horseAge:2,performances:p.sources.racePerformance.data.data.filter(r=>String(r.horseCode).replace(/^0+/,'')===p.horseCode.replace(/^0+/,'')).map(r=>({...r,race:r}))};
 const d=prepare(h);const get=async u=>{if(!responses.has(u))throw Error('missing');return responses.get(u);};
 d.additional=await collectReportSources(d,{fetchJSON:get,now:new Date(p.extractedAt)});
 const a=d.additional;assert.equal(a.localResults.length,3);assert.equal(a.coverage.localResults.excluded,3);assert.equal(a.sales.length,1);assert.equal(a.sales[0].price,850000);assert.equal(a.sales[0].sources.length,2);assert.equal(a.sectionalsStrides.length,3);assert.equal(a.racingTV.length,3);assert.equal(a.entries.length,2);
 const empty=await collectReportSources(d,{fetchJSON:async()=>{throw Error('offline');}});assert.equal(empty.sales.length,0);assert.equal(empty.sectionalsStrides.length,0);
 const keys=['executive','pedigree','career','suitability','purchase','market','sales','sectionals','strides','entries','diligence'];
 const report=Object.fromEntries(keys.map(k=>[k,'Offline report regression placeholder; not a live AI analysis.']));
 const result=await narrative(d,{MODEL:'test',anthropicClient:()=>({messages:{create:async payload=>{assert.ok(JSON.parse(payload.messages[0].content).additional.sales.length);return {content:[{type:'text',text:JSON.stringify(report)}]};}}})});assert.deepEqual(result,report);
 console.log('PASS: matched identities, sales deduplication, entries, Racing TV, sectionals, missing sources, AI payload');
 try{require.resolve('pdfkit');}catch{console.log('SKIP PDF smoke test: install existing pdfkit dependency');return;}
 const pdf=await render(d,report);assert.equal(pdf.subarray(0,5).toString(),'%PDF-');console.log('PASS: PDF rendering');
})().catch(e=>{console.error(e);process.exitCode=1;});
