import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { observationOptions, observationTime, mergeObservations, observationWindow, resolveTimeUrl } from '../src/observationCore.js';
import { observationState, planObservationWrites, commitObservationPlan } from '../src/observationStorage.js';
import { fetchCustomApi } from '../src/restApi.js';
import { prepareClimate, cismetRecords, heidelbergRecords, CLIMATE_WARNINGS } from '../src/climateStation.js';
import { validateSource, importTemplates } from '../src/importTemplates.js';
const options = observationOptions({recordTimestampPath:'/time',recordKeyPaths:'/sensor',recordTimeZone:'UTC',incremental:true,initialLookbackHours:24,windowHours:6,overlapMinutes:30});
const at='2026-10-21T12:00:00.000Z', index='https://pod.example/alice/test/readings.json';
function fakePod() {
 const files=new Map(),calls=[];let serial=0,fail='';
 const fetch=async(url,init={})=>{
  calls.push({url,method:init.method||'GET'});const old=files.get(url);
  if(init.method==='PUT'){
   if(url===fail)return new Response(null,{status:503});
   if(init.headers['If-None-Match']==='*'&&old || init.headers['If-Match']&&init.headers['If-Match']!==old?.etag)return new Response(null,{status:412});
   files.set(url,{body:Buffer.from(init.body),etag:'"'+(++serial)+'"'});return new Response(null,{status:201});
  }
  if(url.endsWith('/'))return new Response(null,{status:200});
  return old?new Response(old.body,{headers:{etag:old.etag,'Content-Type':'application/json'}}):new Response(null,{status:404});
 };
 return {files,calls,fetch,failAt:url=>fail=url,put:(url,value)=>files.set(url,{body:Buffer.from(JSON.stringify(value)),etag:'"'+(++serial)+'"'})};
}
const record=(time,sensor,value=1)=>({time,sensor,value});
async function withBackup(fn){const folder=await fs.mkdtemp(path.join(os.tmpdir(),'observations-'));try{return await fn(folder);}finally{await fs.rm(folder,{recursive:true,force:true});}}
test('time normalization handles offsets, Berlin summer/winter, malformed dates and DST ambiguity',()=>{
 assert.equal(observationTime('2026-10-21T14:00:00','Europe/Berlin'),at);
 assert.equal(observationTime('2026-12-21T13:00:00','Europe/Berlin'),'2026-12-21T12:00:00.000Z');
 assert.equal(observationTime('2026-10-21T14:00:00+02:00'),at);
 for(const value of ['2026-02-30T10:00:00Z','2026-10-21T25:00:00Z','not-a-date','2026-10-25T02:30:00','2026-03-29T02:30:00'])assert.throws(()=>observationTime(value,'Europe/Berlin'),/invalid or ambiguous/);
 assert.equal(observationTime('2026-10-25T02:30:00+02:00'),'2026-10-25T00:30:00.000Z');
});
test('generic identity deduplicates repeated records and accepts late older measurements without altering previous rows',()=>{
 const old=[record('2026-10-21T12:00:00Z','a',7)];const input=[record('2026-10-21T14:00:00+02:00','a',99),record('2026-10-21T11:00:00Z','a',3),record('2026-10-21T11:00:00Z','a',3),record('2026-10-21T12:00:00Z','b',4)];
 const result=mergeObservations(old,input,options);assert.deepEqual(result.rows[0],old[0]);assert.equal(result.rows.length,3);assert.equal(result.added,2);assert.equal(result.duplicates,2);assert.throws(()=>mergeObservations([], [{time:at}],options),/identifier/);
});
test('generic windows advance by bounded ranges with overlap and a stable starting point',()=>{
 const first=observationWindow(null,options,new Date(at));assert.equal(first.from,'2026-10-20T12:00:00.000Z');assert.equal(first.to,'2026-10-20T18:00:00.000Z');
 const second=observationWindow({startedFrom:first.startedFrom,coveredUntil:first.to},options,new Date(at));assert.equal(second.from,'2026-10-20T17:30:00.000Z');assert.equal(second.to,'2026-10-21T00:00:00.000Z');
 assert.throws(()=>observationOptions({overlapMinutes:-1}),/settings/);assert.throws(()=>observationOptions({incremental:'yes'}),/settings/);assert.throws(()=>observationOptions({recordTimeZone:'Moon/Sea'}),/settings/);
});
test('time URL expansion preserves the source origin and supplies UTC without milliseconds',()=>{
 const w=observationWindow(null,options,new Date('2026-10-21T12:00:00.123Z'));
 const result=new URL(resolveTimeUrl('https://api.example/readings/{from}?end={to}&now={now}',w));assert.equal(result.origin,'https://api.example');assert.equal(result.searchParams.get('end'),'2026-10-20T18:00:00Z');assert(!result.href.includes('.123'));
 assert.throws(()=>resolveTimeUrl('https://{from}.example/path',w),/placeholders/);assert.throws(()=>resolveTimeUrl('https://api.example/?end={to}',w),/requires/);assert.throws(()=>resolveTimeUrl('https://api.example/?from={from}&x={secret}',w),/placeholders/);
});
test('REST observation mode expands windows, selects records, filters out-of-window data and deduplicates before preview',async()=>{
 let requested;
 const w={from:'2026-10-21T11:00:00.000Z',to:at,now:at,startedFrom:'2026-10-21T11:00:00.000Z'};
 const response=await fetchCustomApi({endpoint:'https://api.example/?start={from}&end={to}',options:{storageMode:'observations',recordTimestampPath:'/time',recordKeyPaths:'/sensor',incremental:true,responsePath:'/items'}},{window:w,fetcher:async(url)=>{requested=new URL(url);return new Response(JSON.stringify({items:[record(at,'a'),record(at,'a'),record('2026-10-22T00:00:00Z','a')]}),{headers:{'Content-Type':'application/json'}});}});
 assert.equal(requested.searchParams.get('start'),'2026-10-21T11:00:00Z');assert.equal(response.body.length,1);assert.deepEqual(response.window,w);
});
test('observation planning is read-only; successful commits retain daily files, detect duplicate retries and advance checkpoints last',async()=>withBackup(async backup=>{
 const pod=fakePod(),w=observationWindow(null,options,new Date(at));
 const p=await planObservationWrites(pod.fetch,index,[record('2026-10-20T13:00:00Z','a')],options,{window:w});assert(pod.calls.every(c=>c.method==='GET'));assert.equal(p.operations.at(-1).path,'readings.json');
 await commitObservationPlan(pod.fetch,p,backup);const saved=await observationState(pod.fetch,index,options);assert.equal(saved.value.coveredUntil,w.to);assert.equal(saved.value.days.length,1);
 const again=await planObservationWrites(pod.fetch,index,[record('2026-10-20T13:00:00Z','a')],options,{window:w});assert.equal(again.added,0);assert.equal(again.duplicates,1);assert.equal(again.operations.length,0);
 const next=observationWindow(saved.value,options,new Date(at)),p2=await planObservationWrites(pod.fetch,index,[record('2026-10-20T14:00:00Z','a')],options,{window:next});
 await commitObservationPlan(pod.fetch,p2,backup);const records=JSON.parse(pod.files.get(index+'.day-2026-10-20.json').body);assert.equal(records.length,2);assert.deepEqual(records[0],record('2026-10-20T13:00:00Z','a'));
}));
test('failed data or checkpoint writes never skip records on retry, and stale plans cannot overwrite newer history',async()=>withBackup(async backup=>{
 const pod=fakePod(),w=observationWindow(null,options,new Date(at)),rows=[record('2026-10-20T13:00:00Z','a')];
 const p=await planObservationWrites(pod.fetch,index,rows,options,{window:w});pod.failAt(index);await assert.rejects(commitObservationPlan(pod.fetch,p,backup),/503/);assert(!pod.files.has(index));assert(pod.files.has(index+'.day-2026-10-20.json'));
 pod.failAt('');const retry=await planObservationWrites(pod.fetch,index,rows,options,{window:w});assert.equal(retry.added,0);await commitObservationPlan(pod.fetch,retry,backup);assert.equal(JSON.parse(pod.files.get(index+'.day-2026-10-20.json').body).length,1);
 await assert.rejects(commitObservationPlan(pod.fetch,p,backup),/changed concurrently/);
 const saved=(await observationState(pod.fetch,index,options)).value,w2=observationWindow(saved,options,new Date(at));
 const p2=await planObservationWrites(pod.fetch,index,[record('2026-10-20T19:00:00Z','a')],options,{window:w2});pod.failAt(index+'.day-2026-10-20.json');await assert.rejects(commitObservationPlan(pod.fetch,p2,backup),/503/);assert.equal((await observationState(pod.fetch,index,options)).value.coveredUntil,w.to);
}));
test('configuration changes and foreign history formats leave existing targets untouched',async()=>{
 const pod=fakePod();pod.put(index,{profile:'Custom API Response',entries:[]});await assert.rejects(observationState(pod.fetch,index,options),/invalid/);
 pod.files.clear();const p=await planObservationWrites(pod.fetch,index,[],options);pod.put(index,p.state);await assert.rejects(observationState(pod.fetch,index,observationOptions({recordTimestampPath:'/other'})),/different configuration/);assert(pod.calls.every(c=>c.method==='GET'));
});
const cismet={type:'FeatureCollection',features:[{properties:{stationId:104,sensors:[{id:1,name:'Luft_Temperatur',unit:'°C',value:12,timestamp:'2026-10-21T14:00:00'}]}}]};
const historical=[{stationID:{value:104},dateObserved:{value:'2026-10-21T11:30:00Z'},temperature:{value:11}},{stationID:{value:104},dateObserved:{value:'2026-10-21T12:00:00Z'},temperature:{value:12}}];
test('Wuppertal current and historical records share identities and units; invalid station data is rejected',()=>{
 const current=cismetRecords(cismet),archive=heidelbergRecords(historical),cfg=observationOptions({recordTimestampPath:'/observedAt',recordKeyPaths:['/stationId','/sensorId']});assert.equal(mergeObservations([],archive.concat(current),cfg).rows.length,2);assert.equal(current[0].observedAt,at);assert.equal(current[0].unit,'°C');assert.throws(()=>heidelbergRecords([{stationID:{value:1}}]),/Invalid climate/);
 const template=importTemplates().find(p=>p.id==='wuppertal-climate');assert(template.requiresSourceSecret);assert.equal(template.defaultSchedule.seconds,600);
});
test('Wuppertal preview writes nothing and sends the key only to Heidelberg; repeated runs keep old readings',async()=>withBackup(async backup=>{
 const pod=fakePod(),calls=[],source=validateSource('wuppertal-climate',{initialLookbackHours:1});
 const fetcher=async(url,init)=>{calls.push({url,headers:init.headers});return new Response(JSON.stringify(url.includes('tiles.cismet.de')?cismet:historical),{headers:{'Content-Type':'application/json'}});};
 const opts={source,sourceSecret:'secret',podFetch:pod.fetch,targetBase:'https://pod.example/alice/test/',fetcher,now:new Date(at)};
 const operations=await prepareClimate({...opts,preview:true});assert(pod.calls.every(c=>c.method==='GET'));assert.equal(calls[0].headers['X-KLIMASRV-AUTH'],undefined);assert.equal(calls[1].headers['X-KLIMASRV-AUTH'],'secret');
 await commitObservationPlan(pod.fetch,{base:opts.targetBase,operations},backup);const again=await prepareClimate(opts);assert.equal(again.observationResult.added,0);assert.equal(calls.length,3);assert.equal(again.observationResult.duplicates,1);
}));
test('Wuppertal preserves its backfill checkpoint during outages, retains current data and throttles failed retries',async()=>withBackup(async backup=>{
 const pod=fakePod(),source=validateSource('wuppertal-climate',{initialLookbackHours:1}),calls=[];
 const fetcher=async url=>{calls.push(url);return url.includes('tiles.cismet.de')?new Response(JSON.stringify(cismet)):new Response(null,{status:503});};
 const opts={source,sourceSecret:'secret',podFetch:pod.fetch,targetBase:'https://pod.example/alice/test/',fetcher,now:new Date(at)};
 const operations=await prepareClimate(opts);assert(operations.warnings.includes(CLIMATE_WARNINGS.backfill));await commitObservationPlan(pod.fetch,{base:opts.targetBase,operations},backup);
 const stored=JSON.parse(pod.files.get(opts.targetBase+'weather-history.json').body);assert.equal(stored.coveredUntil,null);assert.equal(stored.lastBackfillSucceeded,false);
 await prepareClimate({...opts,now:new Date('2026-10-21T12:10:00Z')});assert.equal(calls.filter(url=>url.includes('klima.rgeo.de')).length,1);
 await assert.rejects(prepareClimate({...opts,preview:true}),/503/);
}));

test('Cismet wind direction text is converted to numeric degrees without interpreting unknown text',()=>{const value=structuredClone(cismet);value.features[0].properties.sensors=[{id:5,unit:'°',value:'168° SSO',timestamp:'2026-10-21T14:00:00'}];assert.equal(cismetRecords(value)[0].value,168);value.features[0].properties.sensors[0].value='unknown';assert.throws(()=>cismetRecords(value),/Invalid climate/);});

test('existing scalar or null documents are rejected without overwriting them',async()=>{
 for (const value of [null, false, 0, '', [], {profile:'Observation history',days:[null]}]) {
  const pod=fakePod();pod.put(index,value);
  await assert.rejects(()=>planObservationWrites(pod.fetch,index,[],options),/history is invalid/);
  assert(pod.calls.every(c=>c.method==='GET'));
 }
 const pod=fakePod();pod.put(index+'.day-2026-10-21.json',null);
 await assert.rejects(()=>planObservationWrites(pod.fetch,index,[record(at,'a')],options),/array of records/);
 assert(pod.calls.every(c=>c.method==='GET'));
});

test('a malformed Cismet response cannot overwrite a valid current snapshot when backfill succeeds',async()=>withBackup(async backup=>{
 const pod=fakePod(),base='https://pod.example/alice/test/',source=validateSource('wuppertal-climate',{initialLookbackHours:1});pod.put(base+'current.geojson',cismet);
 const before=pod.files.get(base+'current.geojson').body;
 const operations=await prepareClimate({source,sourceSecret:'secret',podFetch:pod.fetch,targetBase:base,now:new Date(at),fetcher:async url=>new Response(JSON.stringify(url.includes('tiles.cismet.de')?{error:'bad upstream response'}:historical))});
 assert(operations.warnings.includes(CLIMATE_WARNINGS.current));assert(!operations.some(op=>op.path==='current.geojson'));
 await commitObservationPlan(pod.fetch,{base,operations},backup);assert.deepEqual(pod.files.get(base+'current.geojson').body,before);
}));
