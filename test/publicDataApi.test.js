import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { discoverPublicData,dataId,recordsFromDocument,queryRecords,asCsv,pointer } from '../src/publicDataModel.js';
import { readPublicHistory } from '../src/publicDataHistory.js';
import { registerPublicDataRoutes,publicDataOpenApi } from '../src/publicDataApi.js';
import { readPublicCatalogDocument } from '../src/publicCatalogRead.js';

const registry='https://pods.example/registry/',root='https://pods.example/alice/',cat=root+'catalog/cat.ttl',record=root+'catalog/ds/weather.ttl',source=root+'public/weather.json.gz',dataset=record+'#it',dist=record+'#dist';
const prefixes='@prefix dcat:<http://www.w3.org/ns/dcat#>. @prefix dct:<http://purl.org/dc/terms/>. @prefix foaf:<http://xmlns.com/foaf/0.1/>. ';
const snapshot={revision:'catalog-1',members:[{webId:root+'profile/card#me',catalogUrl:cat+'#it'}],documents:[{url:cat,body:prefixes+`<#it> a dcat:Catalog; dcat:record <${record}>; dcat:service <${record}#service>.`},{url:record,body:prefixes+`<> a dcat:CatalogRecord;foaf:primaryTopic <#it>. <#it> a dcat:Dataset; dct:title "Weather"; dcat:distribution <#dist>. <#dist> a dcat:Distribution; dcat:downloadURL <${source}>;dcat:mediaType "application/json";dct:conformsTo <https://example.org/model>. <#service> a dcat:DataService;dct:title "Weather API";dcat:endpointURL <https://api.example/v1>;dcat:servesDataset <#it>.`}]};
const rows=[{observedAt:'2026-10-22T00:00:00Z',station:'a',value:4},{observedAt:'2026-10-22T01:00:00Z',station:'a',value:5},{observedAt:'2026-10-22T02:00:00Z',station:'b',value:6}];

test('discovery follows registry members, service links and same-Pod distributions only',()=>{
 const result=discoverPublicData(snapshot);assert.equal(result.datasets.length,1);assert.equal(result.services.length,1);assert.equal(result.datasets[0].id,dataId(dist));
 const changed=structuredClone(snapshot);changed.documents[1].body=changed.documents[1].body.replace(source,'https://elsewhere.example/private.json');assert.equal(discoverPublicData(changed).datasets.length,0);
 assert.equal(discoverPublicData({...snapshot,members:[]}).datasets.length,0);
});
test('inclusive/exclusive time window, timezone offsets, latest ties and source values',()=>{
 const result=queryRecords(rows,{from:'2026-10-22T02:00:00+02:00',to:'2026-10-22T02:00:00Z'});assert.deepEqual(result.records,rows.slice(0,2));assert.equal(result.timeField,'observedAt');
 assert.deepEqual(queryRecords([...rows,rows[2]],{},{latest:true}).records,[rows[2],rows[2]]);
 assert.deepEqual(queryRecords([],{from:'2026-10-22T00:00:00Z'},{latest:true}).records,[]);
 assert.throws(()=>queryRecords([{a:1}],{},{latest:true}),/timeField/);
 assert.throws(()=>queryRecords([...rows,{observedAt:'yesterday'}],{timeField:'observedAt'},{latest:true}),/valid timestamp/);
});
test('generic field selection never evaluates code or traverses prototypes',()=>{
 assert.deepEqual(queryRecords(rows,{field:'station',equals:'a',fields:'observedAt,value',limit:'1'}).records,[{observedAt:rows[0].observedAt,value:4}]);
 assert.throws(()=>pointer({},'/constructor/prototype'),/Invalid field/);
 for(const q of [{limit:'1001'},{offset:'-1'},{limit:['2','3']},{exec:'anything'},{from:'2026-10-22'},{field:'station'}])assert.throws(()=>queryRecords(rows,q));
});
test('Solid Sync, JSON pointer arrays, CSV quoting and NDJSON preserve records',()=>{
 assert.deepEqual(recordsFromDocument(JSON.stringify({entries:rows}),'application/json'),rows);
 assert.deepEqual(recordsFromDocument(JSON.stringify({data:{rows}}),'application/json',{recordsPath:'/data/rows'}),rows);
 assert.deepEqual(recordsFromDocument('time;label;value\r\n20261022;"one;two";-2.4\r\n','text/csv'),[{time:'20261022',label:'one;two',value:'-2.4'}]);
 assert.deepEqual(recordsFromDocument(rows.map(r=>JSON.stringify(r)).join('\n'),'application/x-ndjson'),rows);
 assert.match(asCsv([{value:'=HYPERLINK("x")',negative:'-2.4'}]),/"'=HYPERLINK/);assert.match(asCsv([{value:-2.4}]),/"-2.4"/);
 assert.throws(()=>recordsFromDocument('[','application/json'),/invalid structured/);
});
test('catalog retry recovers transient responses but never retries revoked access',async()=>{
 let calls=0;const result=await readPublicCatalogDocument(async()=>{if(++calls===1)throw Object.assign(new Error('busy'),{status:503});return {body:'ok'};},source,{}, {wait:async()=>{}});assert.equal(result.body,'ok');assert.equal(calls,2);
 calls=0;await assert.rejects(()=>readPublicCatalogDocument(async()=>{calls++;throw Object.assign(new Error('denied'),{status:403});},source,{}, {wait:async()=>{}}));assert.equal(calls,1);
});
test('HTTP API checks anonymity, revocation, registry membership and pagination revisions',async t=>{
 let body=JSON.stringify(rows),deny=false;const calls=[];const app=express();
 const scheduler={registries:[{url:registry}],getCatalog:r=>r===registry?snapshot:null};
 registerPublicDataRoutes(app,scheduler,{readDocument:async(url,options)=>{calls.push({url,options});if(deny)throw Object.assign(new Error('denied'),{status:403});return {url,contentType:url===record?'text/turtle':'application/json',body:url===record?snapshot.documents[1].body:body};}});
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>{server.closeAllConnections();server.close();});
 const base=`http://127.0.0.1:${server.address().port}/public-data/v1`,endpoint=base+'/datasets/'+dataId(dist)+'/data?registry='+encodeURIComponent(registry);
 let r=await fetch(endpoint+'&limit=1');assert.equal(r.status,200);const first=await r.json();assert.equal(first.records[0].value,4);assert.equal(first.nextOffset,1);assert.equal(calls.length,2);assert(calls.every(c=>!c.options.headers&&!c.options.authorization));
 r=await fetch(endpoint+'&offset=1&limit=1');assert.equal(r.status,409);
 r=await fetch(endpoint+'&offset=1&limit=1&revision='+first.revision);assert.equal(r.status,200);assert.equal((await r.json()).records[0].value,5);
 body=JSON.stringify([...rows,{observedAt:'2026-10-22T03:00:00Z',value:7}]);r=await fetch(endpoint+'&offset=1&revision='+first.revision);assert.equal(r.status,409);
 deny=true;r=await fetch(endpoint);assert.equal(r.status,403);assert(!(await r.text()).includes('observedAt'));
 r=await fetch(endpoint.replace(encodeURIComponent(registry),encodeURIComponent('https://attacker.example/')));assert.equal(r.status,404);
 r=await fetch(endpoint,{headers:{origin:'https://attacker.example'}});assert.equal(r.status,403);
 r=await fetch(base+'/openapi.json');assert.equal(r.status,200);assert.equal((await r.json()).openapi,'3.1.0');
 assert(publicDataOpenApi().paths['/datasets/{id}/latest']);
});

test('invalid calendar dates are rejected and selectors are checked before reading data',()=>{
 for(const from of ['2026-02-30T00:00:00Z','2026-10-22T24:00:00Z','2026-02-29T00:00:00Z'])assert.throws(()=>queryRecords(rows,{from}));
 assert.throws(()=>queryRecords([],{fields:'/constructor/prototype'}));
});
test('indexed gzip daily histories preserve rows, bound time windows and reject foreign paths',async()=>{
 const url=root+'public/weather-history.json',index={profile:'Observation history',timestampPath:'/observedAt',days:[21,22].map(d=>({date:`2026-10-${d}`,file:`weather-history.json.day-2026-10-${d}.json`,compressedFile:`weather-history.json.day-2026-10-${d}.json.gz`}))};
 const calls=[];const read=async(url,options)=>{calls.push(url);return {url,body:JSON.stringify(rows),contentType:'application/json'};};
 const result=await readPublicHistory({url,body:JSON.stringify(index)},{from:'2026-10-22T00:00:00Z',to:'2026-10-23T00:00:00Z'},read,{});
 assert.deepEqual(result.records,rows);assert.equal(result.timeField,'/observedAt');assert.equal(calls.length,1);assert(calls[0].endsWith('.json.gz'));
 index.days[0].compressedFile='https://attacker.example/private';await assert.rejects(()=>readPublicHistory({url,body:JSON.stringify(index)},{},read,{}),/Invalid observation history/);
 assert.equal(calls.length,1);
});
