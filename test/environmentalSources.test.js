import test from 'node:test';
import assert from 'node:assert/strict';
import {discoverEnvironmentalSources,resolveEnvironmentalSource,readEnvironmentalSource,ENV} from '../src/environmentalSources.js';
const root='https://pod.example/alice/',record=root+'catalog/ds/soil.ttl',catalog=root+'catalog/cat.ttl';
const prefixes='@prefix dcat:<http://www.w3.org/ns/dcat#>. @prefix dct:<http://purl.org/dc/terms/>. @prefix foaf:<http://xmlns.com/foaf/0.1/>. ';
const make=()=>({registryUrl:'https://registry.example/city/',members:[{webId:root+'profile/card#me',catalogUrl:catalog+'#it'}],documents:[{url:catalog,body:prefixes+`<#it> a dcat:Catalog; dcat:dataset <${record}#it>.`},{url:record,body:prefixes+`<> a dcat:CatalogRecord; foaf:primaryTopic <#it>. <#it> a dcat:Dataset; dct:title "Soil"; dcat:distribution <#dist>. <#dist> a dcat:Distribution; dct:conformsTo <https://models.example/ioplant-observations-v1.schema.json>; dcat:downloadURL <${root}public/a.json>.`}]});
test('catalog discovery preserves metadata and strictly follows registry membership and linked records',()=>{
 const s=make(),[source]=discoverEnvironmentalSources(s);assert.equal(source.adapter,'ioplant-v1');assert.equal(source.name,'Soil');assert.equal(source.ownerWebId,root+'profile/card#me');assert.equal(source.catalogUrl,record+'#it');
 s.members=[];assert.deepEqual(discoverEnvironmentalSources(s),[]);
 const other=make();other.documents[0].body=prefixes+'<#it> a dcat:Catalog.';assert.deepEqual(discoverEnvironmentalSources(other),[]);
});
test('does not execute metadata programs or follow foreign/credentialed source addresses',()=>{
 for(const url of ['https://foreign.example/a.json','https://pod.example/bob/a.json','https://u:p@pod.example/alice/a.json','https://pod.example/alice/a.json?secret=x']){const s=make();s.documents[1].body=s.documents[1].body.replace(root+'public/a.json',url);assert.equal(discoverEnvironmentalSources(s).length,0);}
 const s=make();s.documents[1].body+=` <#dist> <${ENV}adapter> "process.exit()".`;assert.equal(discoverEnvironmentalSources(s).length,0);
});
test('only missing gzip permits a JSON fallback; denied gzip never exposes a sibling',async()=>{
 const source={adapter:'ioplant-v1'},calls=[];
 const r=await readEnvironmentalSource(root+'a.json',source,async url=>{calls.push(url);if(url.endsWith('.gz'))throw Object.assign(Error(),{status:404});return {body:'[]'};});assert.equal(r.body,'[]');assert.equal(calls.length,2);
 calls.length=0;await assert.rejects(readEnvironmentalSource(root+'a.json',source,async url=>{calls.push(url);throw Object.assign(Error(),{status:403});}));assert.equal(calls.length,1);
});
test('archives are resolved from the declared container and exclude foreign children and malformed times',async()=>{
 const container=root+'measurements/',source={adapter:'community-v1',containerUrl:container,sourceUrl:container+'old.json',parameters:{}};
 const body=`<${container}> <http://www.w3.org/ns/ldp#contains> <${container}city-20261021T110000Z.json>, <${container}city-20261022T110000Z.json>, <https://evil.example/city-20261023T110000Z.json>, <${container}city-20261322T110000Z.json>.`;
 const resolved=await resolveEnvironmentalSource(source,async()=>({body}));assert.equal(resolved.files.length,2);assert.equal(resolved.sourceUrl,container+'city-20261022T110000Z.json');
});

import {PublicCacheScheduler} from '../src/publicCacheScheduler.js';
import {registerPublicCacheRoutes} from '../src/publicCacheApi.js';
import {gunzipSync,gzipSync} from 'node:zlib';
import express from 'express';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
const settings={enabled:true,catalogIntervalMs:300000,refreshTimeoutMs:1000};
function multipleSources(count) {
 const snapshot=make(),prototype=snapshot.documents[1];
 snapshot.documents[0].body=prefixes+`<#it> a dcat:Catalog; dcat:dataset ${Array.from({length:count},(_,i)=>`<${record}-${i}#it>`).join(', ')}.`;
 snapshot.documents.splice(1,1,...Array.from({length:count},(_,i)=>({url:record+'-'+i,body:prototype.body.replace(root+'public/a.json',root+'public/source-'+i+'.json')})));
 return snapshot;
}
test('compressed source cache retains histories whose combined decoded size exceeds its storage budget',async()=>{
 const snapshot=multipleSources(5),body=JSON.stringify([{value:'retained history'.repeat(1024)}]);
 const budget=1024,calls=[];
 assert.ok(Buffer.byteLength(body)*5>budget);assert.ok(gzipSync(body).length*5<budget);
 const scheduler=new PublicCacheScheduler({settings,registries:[],maxEnvironmentalCompressedBytes:budget,readDocument:async(url,options)=>{
  calls.push({url,options});return {url,body,contentType:'application/json'};
 }});
 await scheduler.refreshEnvironmentalSources(snapshot.registryUrl,snapshot,new AbortController().signal);
 const cached=scheduler.getEnvironmentalSources(snapshot.registryUrl);
 assert.equal(cached.documents.size,5);assert.ok(cached.sources.every(s=>!s.error&&s.bytes===Buffer.byteLength(body)));
 for(const doc of cached.documents.values())assert.equal(gunzipSync(doc.compressedBody).toString(),body);
 assert.ok(calls.every(({url,options})=>url.endsWith('.json.gz')&&options.maxBytes===32*1024*1024&&options.maxDecodedBytes===128*1024*1024));
});
test('parallel source compression cannot exceed the actual stored-byte budget',async()=>{
 const snapshot=multipleSources(3),body=JSON.stringify([{value:randomBytes(4096).toString('hex')}]);
 const budget=gzipSync(body).length*2;
 const scheduler=new PublicCacheScheduler({settings,registries:[],maxEnvironmentalCompressedBytes:budget,readDocument:async url=>({url,body,contentType:'application/json'})});
 await scheduler.refreshEnvironmentalSources(snapshot.registryUrl,snapshot,new AbortController().signal);
 const cached=scheduler.getEnvironmentalSources(snapshot.registryUrl);
 assert.equal(cached.documents.size,2);assert.equal(cached.sources.filter(s=>s.error==='unavailable').length,1);
 assert.equal([...cached.documents.values()].reduce((total,doc)=>total+doc.compressedBody.length,0),budget);
});
test('source storage accounts for gzip overhead and rejects an invalid capacity',async()=>{
 const snapshot=make(),body='[]';
 const scheduler=new PublicCacheScheduler({settings,registries:[],maxEnvironmentalCompressedBytes:gzipSync(body).length-1,readDocument:async url=>({url,body,contentType:'application/json'})});
 await scheduler.refreshEnvironmentalSources(snapshot.registryUrl,snapshot,new AbortController().signal);
 assert.equal(scheduler.getEnvironmentalSources(snapshot.registryUrl).documents.size,0);
 for(const capacity of [0,-1,NaN,Infinity,1.5,256*1024*1024+1])assert.throws(()=>new PublicCacheScheduler({maxEnvironmentalCompressedBytes:capacity}),/capacity/);
});
test('source snapshots isolate registries, remove revoked data and expire',async()=>{
 let now=1000,denied=false;const snapshot=make();
 const scheduler=new PublicCacheScheduler({settings,registries:[],now:()=>now,readDocument:async url=>{if(denied)throw Object.assign(Error(),{status:403});return {url,body:'[{"value":12}]',contentType:'application/json'};}});
 await scheduler.refreshEnvironmentalSources(snapshot.registryUrl,snapshot,new AbortController().signal);
 const url=root+'public/a.json';assert.equal(gunzipSync((await scheduler.getEnvironmentalFile(snapshot.registryUrl,url)).compressedBody).toString(),'[{"value":12}]');
 assert.equal(await scheduler.getEnvironmentalFile('https://registry.example/other/',url),null);
 assert.equal(await scheduler.getEnvironmentalFile(snapshot.registryUrl,root+'private.json'),null);
 denied=true;await scheduler.refreshEnvironmentalSources(snapshot.registryUrl,snapshot,new AbortController().signal);
 assert.equal(scheduler.getEnvironmentalSources(snapshot.registryUrl).documents.size,0);
 denied=false;await scheduler.refreshEnvironmentalSources(snapshot.registryUrl,snapshot,new AbortController().signal);
 now+=300001;assert.equal(scheduler.getEnvironmentalSources(snapshot.registryUrl),null);
});
test('archive reads deduplicate in flight and discard results when membership changes',async()=>{
 const registry='https://registry.example/city/';let finish,calls=0;
 const pending=new Promise(resolve=>{finish=resolve;});
 const scheduler=new PublicCacheScheduler({settings,registries:[],readDocument:async url=>{calls++;await pending;return {url,body:'[]',contentType:'application/json'};}});
 const url=root+'history.json';const snapshot={sources:[{adapter:'community-v1',files:[{url}]}],documents:new Map(),...scheduler.stamp(300000)};
 scheduler.environmentalSources.set(registry,snapshot);
 const a=scheduler.getEnvironmentalFile(registry,url),b=scheduler.getEnvironmentalFile(registry,url);
 assert.equal(calls,1);scheduler.environmentalSources.delete(registry);finish();
 assert.deepEqual(await Promise.all([a,b]),[null,null]);assert.equal(snapshot.documents.size,0);
});
test('a refresh during a shared history read revalidates the file in the new snapshot',async()=>{
 const registry='https://registry.example/city/',url=root+'history.json';let finish,calls=0;
 const pending=new Promise(resolve=>{finish=resolve;});
 const scheduler=new PublicCacheScheduler({settings,registries:[],readDocument:async target=>{
  calls++;if(calls===1)await pending;return {url:target,body:JSON.stringify([calls]),contentType:'application/json'};
 }});
 const snapshot=()=>({sources:[{adapter:'community-v1',files:[{url}]}],documents:new Map(),...scheduler.stamp(300000)});
 const before=snapshot();scheduler.environmentalSources.set(registry,before);
 const a=scheduler.getEnvironmentalFile(registry,url),b=scheduler.getEnvironmentalFile(registry,url);
 const after=snapshot();scheduler.environmentalSources.set(registry,after);finish();
 const results=await Promise.all([a,b]);
 assert.equal(calls,2);assert.ok(results.every(doc=>gunzipSync(doc.compressedBody).toString()==='[2]'));
 assert.equal(before.documents.size,0);assert.equal(after.documents.size,1);assert.equal(scheduler.environmentalReads.size,0);
});
test('a refreshed cached file supersedes an older in-flight result',async()=>{
 const registry='https://registry.example/city/',url=root+'history.json';let finish,calls=0;
 const pending=new Promise(resolve=>{finish=resolve;});
 const scheduler=new PublicCacheScheduler({settings,registries:[],readDocument:async()=>{calls++;await pending;return {url,body:'[1]',contentType:'application/json'};}});
 const snapshot=()=>({sources:[{adapter:'community-v1',files:[{url}]}],documents:new Map(),...scheduler.stamp(300000)});
 scheduler.environmentalSources.set(registry,snapshot());const request=scheduler.getEnvironmentalFile(registry,url);
 const after=snapshot(),fresh={compressedBody:gzipSync('[2]'),contentType:'application/json',downloadUrl:url};after.documents.set(url,fresh);
 scheduler.environmentalSources.set(registry,after);finish();assert.equal(await request,fresh);assert.equal(calls,1);
});
test('history refresh never exposes a removed file or reuses a read after public access is denied',async()=>{
 for(const remove of [true,false]){
  const registry='https://registry.example/city/',url=root+'history.json';let finish,calls=0;
  const pending=new Promise(resolve=>{finish=resolve;});
  const scheduler=new PublicCacheScheduler({settings,registries:[],readDocument:async()=>{
   calls++;if(calls>1)throw Object.assign(Error('Forbidden'),{status:403});await pending;return {url,body:'[1]',contentType:'application/json'};
  }});
  const before={sources:[{adapter:'community-v1',files:[{url}]}],documents:new Map(),...scheduler.stamp(300000)};
  scheduler.environmentalSources.set(registry,before);const request=scheduler.getEnvironmentalFile(registry,url);
  const after={...before,sources:remove?[]:before.sources,documents:new Map()};scheduler.environmentalSources.set(registry,after);finish();
  if(remove)assert.equal(await request,null);else await assert.rejects(request,{status:403});
  assert.equal(after.documents.size,0);assert.equal(before.documents.size,0);
 }
});
test('continuous cache replacement remains bounded and releases the in-flight slot',async()=>{
 const registry='https://registry.example/city/',url=root+'history.json';let calls=0;
 const snapshot=()=>({sources:[{adapter:'community-v1',files:[{url}]}],documents:new Map(),...scheduler.stamp(300000)});
 const scheduler=new PublicCacheScheduler({settings,registries:[],readDocument:async()=>{calls++;scheduler.environmentalSources.set(registry,snapshot());return {url,body:'[]',contentType:'application/json'};}});
 scheduler.environmentalSources.set(registry,snapshot());
 await assert.rejects(scheduler.getEnvironmentalFile(registry,url),/changed repeatedly/);assert.equal(calls,3);assert.equal(scheduler.environmentalReads.size,0);
});
test('source API returns metadata and gzip transparently but rejects unknown registry, file and writes',async()=>{
 const snapshot=make(),registry=snapshot.registryUrl;
 const scheduler=new PublicCacheScheduler({settings,registries:[{url:registry}],readDocument:async url=>({url,body:'[]',contentType:'application/json'})});
 await scheduler.refreshEnvironmentalSources(registry,snapshot,new AbortController().signal);
 const app=express();registerPublicCacheRoutes(app,scheduler);const server=app.listen(0,'127.0.0.1');await once(server,'listening');
 const base=`http://127.0.0.1:${server.address().port}/public-cache/environmental-sources`,path=base+'?registry='+encodeURIComponent(registry);
 try{
  const meta=await(await fetch(path)).json();assert.equal(meta.schemaVersion,2);assert.equal(meta.sources.length,1);
  const response=await fetch(path+'&source='+encodeURIComponent(root+'public/a.json'));assert.equal(response.status,200);assert.equal(await response.text(),'[]');assert.equal(response.headers.get('x-source-url'),root+'public/a.json.gz');
  assert.equal((await fetch(path+'&source='+encodeURIComponent(root+'private.json'))).status,404);
  assert.equal((await fetch(base+'?registry=https://other.example/')).status,404);
  assert.equal((await fetch(path,{method:'POST'})).status,404);
 }finally{await new Promise(resolve=>server.close(resolve));}
});

test('station metadata survives unavailable measurements and validates locations without guessing',async()=>{
 const snapshot=make(),geo='http://www.w3.org/2003/01/geo/wgs84_pos#',dct='http://purl.org/dc/terms/';
 snapshot.documents[1].body+=` <#dist> <${ENV}station> <#station>, <#bad>. <#station> a <${ENV}Station>; <${ENV}stationId> "known"; <${ENV}kind> "soil"; <${dct}title> "Known sensor"; <${geo}lat> 51.26; <${geo}long> 7.15. <#bad> a <${ENV}Station>; <${ENV}stationId> "bad"; <${ENV}kind> "soil"; <${dct}title> "Invalid location"; <${geo}lat> 151; <${geo}long> 7.`;
 const source=discoverEnvironmentalSources(snapshot)[0];assert.equal(source.stations.length,1);assert.equal(source.stations[0].lat,51.26);
 const scheduler=new PublicCacheScheduler({settings,registries:[],readDocument:async()=>{throw Object.assign(Error(),{status:503});}});
 await scheduler.refreshEnvironmentalSources(snapshot.registryUrl,snapshot,new AbortController().signal);
 const result=scheduler.getEnvironmentalSources(snapshot.registryUrl);assert.equal(result.documents.size,0);assert.equal(result.sources[0].stations[0].id,'known');
 snapshot.members=[];await scheduler.refreshEnvironmentalSources(snapshot.registryUrl,snapshot,new AbortController().signal);assert.deepEqual(scheduler.getEnvironmentalSources(snapshot.registryUrl).sources,[]);
});
