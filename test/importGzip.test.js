import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { writeImportResource } from '../src/importStorage.js';
import { decodeHistory } from '../src/importGzip.js';
import { observationOptions } from '../src/observationCore.js';
import { planObservationWrites, commitObservationPlan } from '../src/observationStorage.js';
import { validateSource, preserveSourcePaths } from '../src/importTemplates.js';
import { PublicCacheScheduler } from '../src/publicCacheScheduler.js';
const base = 'https://pod.example/alice/test/', url = base + 'sensor.json';
const old = [{ id: 'one', time: '2026-10-20T00:00:00Z', extra: { preserve: 'ä' } }];
function pod() {
  const files = new Map(), calls = []; let version = 0, fail = '', conflict = '';
  const put = (url, body) => files.set(url, { body: Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)), etag: '"' + ++version + '"' });
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body });
    if (url.endsWith('/') && init.method === 'HEAD') return new Response(null);
    const current = files.get(url);
    if (init.method === 'PUT') {
      if (url === fail) return new Response(null, { status: 503 });
      if (url === conflict) { put(url, [...old, {id:'concurrent',time:'2026-10-20T01:00:00Z'}]); conflict = ''; return new Response(null, { status: 412 }); }
      if (current ? init.headers['If-Match'] !== current.etag : init.headers['If-None-Match'] !== '*') return new Response(null, { status: 412 });
      put(url, Buffer.from(init.body)); return new Response(null, { status: 205 });
    }
    return current ? new Response(init.method === 'HEAD' ? null : current.body, { headers: { etag: current.etag, link: `<${url}.acl>; rel="acl"` } }) : new Response(null, { status: 404 });
  };
  return { files, calls, put, fetch, failAt: x => fail = x, conflictAt: x => conflict = x };
}
const operation = rows => ({ op: 'append', path: 'sensor.json', rows, timestampFields: ['time'], keyFields: ['id'], allowHistorical: true, compression: 'gzip' });
async function withBackup(fn) { const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gzip-history-')); try { await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); } }
test('gzip migration preserves every original byte and leaves the old address current on subsequent appends', () => withBackup(async dir => {
  const p = pod(); p.put(url, Buffer.from(JSON.stringify(old, null, 4))); const before = p.files.get(url).body;
  await writeImportResource(p.fetch, base, operation([]), dir);
  assert.deepEqual(p.files.get(url).body, before);
  assert.deepEqual(gunzipSync(p.files.get(url + '.gz').body), before);
  const incoming = { id: 'late', time: '2026-10-19T00:00:00Z' };
  await writeImportResource(p.fetch, base, operation([incoming, incoming]), dir);
  assert.deepEqual(JSON.parse(gunzipSync(p.files.get(url + '.gz').body)), [...old, incoming]);
  assert.deepEqual(gunzipSync(p.files.get(url + '.gz').body), p.files.get(url).body);
  const writes = p.calls.filter(c => c.method === 'PUT').length;
  await writeImportResource(p.fetch, base, operation([incoming]), dir);
  assert.equal(p.calls.filter(c => c.method === 'PUT').length, writes);
}));
test('an interrupted gzip write repairs from JSON on retry without another new measurement', () => withBackup(async dir => {
  const p = pod(); p.put(url, old); await writeImportResource(p.fetch, base, operation([]), dir);
  p.failAt(url + '.gz'); const next = {id:'two',time:'2026-10-21T00:00:00Z'};
  await assert.rejects(writeImportResource(p.fetch, base, operation([next]), dir), /503/);
  assert.deepEqual(JSON.parse(p.files.get(url).body), [...old,next]);
  p.failAt(''); await writeImportResource(p.fetch, base, operation([next]), dir);
  assert.deepEqual(JSON.parse(gunzipSync(p.files.get(url + '.gz').body)), [...old,next]);
}));
test('corrupt or divergent gzip, missing originals and unknown ACLs never get overwritten', () => withBackup(async dir => {
  for (const bytes of [Buffer.from([31,139,8,0]), gzipSync(JSON.stringify([{...old[0], extra:'changed'}]))]) {
    const p=pod();p.put(url,old);p.put(url+'.gz',bytes);
    await assert.rejects(writeImportResource(p.fetch,base,operation([]),dir));
    assert(!p.calls.some(c=>c.method==='PUT'));
  }
  const p=pod();p.put(url+'.gz',gzipSync(JSON.stringify(old)));
  await assert.rejects(writeImportResource(p.fetch,base,operation([]),dir));assert(!p.calls.some(c=>c.method==='PUT'));
  const q=pod();q.put(url,old);q.put(url+'.gz.acl',Buffer.from('existing permissions'));
  await assert.rejects(writeImportResource(q.fetch,base,operation([]),dir),/access rules/);assert(!q.calls.some(c=>c.method==='PUT'));
}));
test('explicit access rules are copied before publishing gzip and retain agents, groups and origin restrictions', () => withBackup(async dir => {
  const p=pod();p.put(url,old);
  p.put(url+'.acl',Buffer.from(`@prefix acl: <http://www.w3.org/ns/auth/acl#>. <#owner> a acl:Authorization; acl:accessTo <${url}>; acl:agent <https://pod.example/alice/profile/card#me>; acl:mode acl:Read, acl:Write, acl:Control. <#reader> a acl:Authorization; acl:accessTo <${url}>; acl:agentGroup <https://pod.example/team#group>; acl:origin <https://app.example>; acl:mode acl:Read.`));
  await writeImportResource(p.fetch,base,operation([]),dir);
  const access=p.files.get(url+'.gz.acl').body.toString();assert(access.includes(url+'.gz>'));assert(access.includes('https://pod.example/team#group'));assert(access.includes('https://app.example'));
  const writes=p.calls.filter(c=>c.method==='PUT');assert.equal(writes[0].url,url+'.gz.acl');assert.equal(writes[1].url,url+'.gz');
  await writeImportResource(p.fetch,base,operation([]),dir);
  p.put(url+'.gz.acl',Buffer.from(`<#only-owner> <http://www.w3.org/ns/auth/acl#accessTo> <${url}.gz>.`));
  const before=p.calls.filter(c=>c.method==='PUT').length;
  await assert.rejects(writeImportResource(p.fetch,base,operation([{id:'new',time:'2026-10-22T00:00:00Z'}]),dir),/access rules/);
  assert.equal(p.calls.filter(c=>c.method==='PUT').length,before);
}));
test('concurrent JSON appends survive migration', () => withBackup(async dir => {
  const p=pod();p.put(url,old);p.conflictAt(url);
  await writeImportResource(p.fetch,base,operation([{id:'three',time:'2026-10-21T00:00:00Z'}]),dir);
  assert.deepEqual(JSON.parse(gunzipSync(p.files.get(url+'.gz').body)).map(r=>r.id),['one','concurrent','three']);
}));
test('gzip inflation is bounded and damaged streams do not become empty histories', async()=>{
  await assert.rejects(decodeHistory(gzipSync(JSON.stringify([{text:'x'.repeat(10000)}])),100),/invalid/);
  await assert.rejects(decodeHistory(gzipSync('[]').subarray(0,12)),/invalid/);
});
test('climate migrates all indexed days without rewriting old JSON and publishes gzip links only after successful writes',()=>withBackup(async dir=>{
  const p=pod(),index=base+'weather-history.json',options=observationOptions({recordTimestampPath:'/time',recordKeyPaths:['/id']});
  const initial=await planObservationWrites(p.fetch,index,old,options);await commitObservationPlan(p.fetch,initial,dir);
  const day=index+'.day-2026-10-20.json',before=p.files.get(day).body;
  const plan=await planObservationWrites(p.fetch,index,[],options,{compression:'gzip'});
  assert.equal(plan.operations[0].path,'weather-history.json.day-2026-10-20.json');
  p.failAt(day+'.gz');await assert.rejects(commitObservationPlan(p.fetch,plan,dir));assert.equal(JSON.parse(p.files.get(index).body).days[0].compressedFile,undefined);
  p.failAt('');await commitObservationPlan(p.fetch,await planObservationWrites(p.fetch,index,[],options,{compression:'gzip'}),dir);
  assert.deepEqual(p.files.get(day).body,before);assert.deepEqual(gunzipSync(p.files.get(day+'.gz').body),before);
  const saved=JSON.parse(p.files.get(index).body);assert.equal(saved.days[0].file,'weather-history.json.day-2026-10-20.json');assert.equal(saved.days[0].compressedFile,saved.days[0].file+'.gz');
}));
test('storage settings are opt-in, restricted to supported imports and cannot strand gzip readers by disabling',()=>{
  assert.equal(validateSource('udsp',{}).historyCompression,'json');
  assert.equal(validateSource('udsp',{historyCompression:'gzip'}).historyCompression,'gzip');
  assert.throws(()=>validateSource('udsp',{historyCompression:'zip'}));
  assert.throws(()=>validateSource('openmeteo',{historyCompression:'gzip'}));
  assert.throws(()=>preserveSourcePaths('udsp',{historyCompression:'gzip'},validateSource('udsp',{})),/cannot be disabled/);
});
test('cache prefers gzip and serves both configured URL forms without duplicating history in memory',async()=>{
  const source='https://solid-community-server.tmdt.info/gesundestal/public/sensor_fixture.json',calls=[];
  const cache=new PublicCacheScheduler({sources:[source],registries:[],settings:{enabled:true,monitoringIntervalMs:600000,refreshTimeoutMs:10000},readDocument:async url=>{calls.push(url);return {url,body:JSON.stringify(old),contentType:'application/json'};}});
  await cache.refreshMonitoring();assert.deepEqual(calls,[source+'.gz']);assert.equal(cache.monitoring.size,1);assert.equal(cache.getMonitoring(source),cache.getMonitoring(source+'.gz'));assert.equal(cache.monitoringSource('https://evil.example/file.json.gz'),null);
});
