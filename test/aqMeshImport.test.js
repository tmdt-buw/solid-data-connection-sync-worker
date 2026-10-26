import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { prepareImport, runImport } from '../src/importRunner.js';
import { importTemplates, validateSource, preserveSourcePaths } from '../src/importTemplates.js';
import { AQ_MESH_CONTEXT, AQ_MESH_ENDPOINT, AQ_MESH_ERRORS } from '../src/aqMeshImport.js';
import { EDITOR_ERRORS } from '../src/importEditor.js';
import { mergeHistory, writeImportResource } from '../src/importStorage.js';

// Synthetic NGSI-LD example, not readings from the Wuppertal station.
const entity = () => ({
  id: 'urn:ngsi-ld:W_ENV_AQMesh_1932', type: 'AirQualityObserved',
  '@context': [AQ_MESH_CONTEXT],
  name: { type: 'Property', value: 'Synthetic test station' },
  no2: { type: 'Property', value: 12.3, unitCode: 'GQ', observedAt: '2026-10-21T10:00:00Z' },
  pm10: { type: 'Property', value: 8.1, unitCode: 'GQ', observedAt: '2026-10-21T09:55:00Z' },
  location: { type: 'GeoProperty', value: { type: 'Point', coordinates: [7.1, 51.2] } }
});
const response = value => async () => new Response(JSON.stringify(value));
const prepare = value => prepareImport('udsp-aq-mesh', { fetcher: response(value) });

test('AQ Mesh uses the exact entity endpoint, tenant and context headers with bounded safe transport', async () => {
  const sample = entity(), calls = [];
  const [op] = await prepareImport('udsp-aq-mesh', { fetcher: async (url, options) => {
    calls.push({url,options}); return new Response(JSON.stringify(sample));
  } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, AQ_MESH_ENDPOINT + sample.id);
  assert.equal(calls[0].options.headers['NGSILD-Tenant'], 'testumwelt');
  assert.equal(calls[0].options.headers.Link, `<${AQ_MESH_CONTEXT}>; rel="http://www.w3.org/ns/json-ld#context"; type="application/ld+json"`);
  assert.equal(calls[0].options.headers.Accept, 'application/ld+json, application/json');
  assert.deepEqual(calls[0].options.internalOrigins, []);
  assert.equal(calls[0].options.maxBytes, 4 * 1024 * 1024);
  assert.equal(op.path, 'sensor_W_ENV_AQMesh_1932.json');
  assert.equal(op.compression, 'gzip');
  assert.deepEqual(op.rows, [{observedAt:'2026-10-21T10:00:00.000Z',entity:sample}]);
});

test('station identity is configurable and stable after creation; existing UDSP defaults stay unchanged', async () => {
  const source=validateSource('udsp-aq-mesh',{entityId:'urn:ngsi-ld:W_ENV_AQMesh_2000'});
  const sample={...entity(),id:source.entityId};
  assert.equal((await prepareImport('udsp-aq-mesh',{source,fetcher:response(sample)}))[0].path,'sensor_W_ENV_AQMesh_2000.json');
  const template=importTemplates().find(t=>t.id==='udsp-aq-mesh');
  assert.equal(template.defaultSchedule.seconds,600);assert.equal(template.requiresSourceSecret,false);
  assert.equal(validateSource('udsp').historyCompression,'json');
  assert.throws(()=>preserveSourcePaths('udsp-aq-mesh',{},source),/Existing output names/);
  assert.throws(()=>preserveSourcePaths('udsp-aq-mesh',{},validateSource('udsp-aq-mesh',{tenant:'other'})),/Existing output names/);
  for (const id of ['urn:ngsi-ld:W_ENV_AQMesh_1932/../x','https://evil.example','urn:ngsi-ld:W_ENV_AQMesh_1932?key=x']) assert.throws(()=>validateSource('udsp-aq-mesh',{entityId:id}));
  assert.throws(()=>validateSource('udsp-aq-mesh',{tenant:'test\r\nHeader: injected'}));
});

test('compacted and full-IRI measurement times retain all original source data',async()=>{
  const sample=entity();delete sample.no2.observedAt;delete sample.pm10.observedAt;
  sample['https://context.udsp.wuppertal.de/smartdatamodels-fields.jsonld#/definitions/dateObserved']={type:'Property',value:'2026-10-21T12:00:00+02:00'};
  const [op]=await prepare(sample);assert.equal(op.rows[0].observedAt,'2026-10-21T10:00:00.000Z');assert.deepEqual(op.rows[0].entity,sample);
  delete sample['https://context.udsp.wuppertal.de/smartdatamodels-fields.jsonld#/definitions/dateObserved'];
  sample.no2['https://uri.etsi.org/ngsi-ld/observedAt']=[{'@value':'2026-10-21T10:05:00Z'}];
  assert.equal((await prepare(sample))[0].rows[0].observedAt,'2026-10-21T10:05:00.000Z');
});

test('repeated snapshots deduplicate, but corrections and delayed attribute updates survive',async()=>{
  const original=entity(), [op]=await prepare(original);
  const reordered=Object.fromEntries(Object.entries(original).reverse());
  const correction=structuredClone(original);correction.no2.value=13;
  const delayed=structuredClone(original);delayed.pm10.observedAt='2026-10-21T09:58:00Z';
  const incoming=[];
  for(const data of [reordered,correction,delayed,correction])incoming.push(...(await prepare(data))[0].rows);
  const result=mergeHistory(op.rows,incoming,op.timestampFields,op.keyFields,{allowHistorical:op.allowHistorical});
  assert.equal(result.added,2);assert.deepEqual(result.rows[0],op.rows[0]);
  assert.deepEqual(result.rows.map(row=>row.entity),[original,correction,delayed]);
});

test('AQ Mesh accepts explicitly zoned provider timestamps with a space and preserves the original entity',async()=>{
  for(const [value,expected] of [
    ['2026-10-25 15:00:00+01:00','2026-10-25T14:00:00.000Z'],
    ['2026-10-25 02:30:00+02:00','2026-10-25T00:30:00.000Z'],
    ['2026-10-25 02:30:00+01:00','2026-10-25T01:30:00.000Z'],
    ['2026-10-25 23:30:00-02:00','2026-10-26T01:30:00.000Z'],
    ['2026-10-25 14:00:00.123456Z','2026-10-25T14:00:00.123Z']
  ]){
    const sample=entity();delete sample.no2.observedAt;delete sample.pm10.observedAt;
    sample.dateObserved={type:'Property',value};sample.dateCreated={type:'Property',value:'2026-10-26 15:00:00+01:00'};
    const before=structuredClone(sample),[op]=await prepare(sample);
    assert.equal(op.rows[0].observedAt,expected);assert.deepEqual(sample,before);assert.deepEqual(op.rows[0].entity,before);
    const merged=mergeHistory(op.rows,op.rows,op.timestampFields,op.keyFields,{allowHistorical:true});assert.equal(merged.added,0);
  }
});

test('AQ Mesh never guesses a zone or normalizes an invalid calendar date into a measurement',async()=>{
  for(const value of ['2026-10-25 02:30:00','2026-10-25T02:30:00','2026-02-30 12:00:00+01:00','2026-02-30T12:00:00Z','2026-10-25 24:00:00Z','2026-10-25 12:00:00+25:00','2026-10-25  12:00:00Z']){
    const sample=entity();delete sample.no2.observedAt;delete sample.pm10.observedAt;sample.dateObserved={type:'Property',value};
    await assert.rejects(prepare(sample),/no valid observation timestamp/);
  }
});

test('invalid identities, error documents, missing measurement times and unzoned dates never produce output',async()=>{
  for(const sample of [[],null,{title:'API problem'}, {...entity(),id:'other'}, {...entity(),type:[]}]) await assert.rejects(prepare(sample),/Invalid AQ Mesh response/);
  for(const value of [null,'2026-10-21T10:00:00','not-a-date']){
    const sample=entity();delete sample.pm10.observedAt;sample.no2.observedAt=value;sample.modifiedAt='2026-10-22T10:00:00Z';
    await assert.rejects(prepare(sample),/no valid observation timestamp/);
  }
  for(const body of ['<html>error</html>',Buffer.from([255,254])])await assert.rejects(prepareImport('udsp-aq-mesh',{fetcher:async()=>new Response(body)}),/Invalid AQ Mesh response/);
});

test('network, HTTP and TLS errors are safe and cause no Pod reads or writes',async()=>{
  const row={provider:'udsp-aq-mesh',targetBase:'https://pod.example/alice/connections/test/aq/',ownerWebId:'https://pod.example/alice/profile/card#me'};
  for(const [fetcher,pattern] of [
    [async()=>{throw Object.assign(Error('TLS private diagnostic'),{code:'EPROTO'});},/AQ Mesh TLS connection failed/],
    [async()=>{throw Error('private URL and key');},/AQ Mesh source is unavailable/],
    [async()=>new Response('secret error body',{status:403}),/^Error: Source returned HTTP 403\.$/]
  ]){
    let calls=0;await assert.rejects(runImport(row,{fetcher,podFetch:async()=>{calls++;throw Error('Unexpected Pod I/O');}}),pattern);assert.equal(calls,0);
  }
  assert(AQ_MESH_ERRORS.every(message=>EDITOR_ERRORS.includes(message)));
});

test('AQ Mesh gzip stores complete history, keeps duplicate polls idempotent and preserves older snapshots',async()=>{
  const files=new Map(),calls=[];let version=0;
  const base='https://pod.example/alice/connections/test/aq/', url=base+'sensor_W_ENV_AQMesh_1932.json';
  const fetcher=async(url,init={})=>{
    calls.push({url,method:init.method});const current=files.get(url);
    if(init.method==='PUT'){
      assert.equal(current?init.headers['If-Match']:init.headers['If-None-Match'],current?current.etag:'*');
      files.set(url,{body:Buffer.from(init.body),etag:'"'+ ++version+'"'});return new Response(null,{status:205});
    }
    return current?new Response(current.body,{headers:{etag:current.etag,link:`<${url}.acl>; rel="acl"`}}):new Response(null,{status:404});
  };
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'aq-mesh-test-'));
  try{
    const [first]=await prepare(entity());await writeImportResource(fetcher,base,first,dir);
    assert.deepEqual(JSON.parse(gunzipSync(files.get(url+'.gz').body)),first.rows);
    const writes=calls.filter(c=>c.method==='PUT').length;
    await writeImportResource(fetcher,base,first,dir);assert.equal(calls.filter(c=>c.method==='PUT').length,writes);
    const next=entity();next.no2.value=20;
    const [second]=await prepare(next);await writeImportResource(fetcher,base,second,dir);
    assert.deepEqual(JSON.parse(gunzipSync(files.get(url+'.gz').body)),[...first.rows,...second.rows]);
    assert.deepEqual(gunzipSync(files.get(url+'.gz').body),files.get(url).body);
  } finally {await fs.rm(dir,{recursive:true,force:true});}
});
