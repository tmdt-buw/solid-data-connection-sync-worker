import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prepareBicycle, bicycleFilename, BICYCLE_STATE_FILE } from '../src/bicycleImport.js';
import { mergeHistory, writeImportResource } from '../src/importStorage.js';
import { importTemplates, validateSource } from '../src/importTemplates.js';

const device = { id: '768bdf5f-6848-4350-aa31-3b2f1893318b', name: 'Bachstraße' };
const base = 'https://pod.example/alice/public/bicycle/';
const source = validateSource('bicycle', { devices: [device], windowHours: 24, overlapMinutes: 60 });
const now = new Date('2026-10-21T12:00:00Z');
const reading = (id, stamp) => ({ id, measured_at: stamp, device_id: device.id, data: { keep: 'original' } });
const filename = bicycleFilename(device);
function fixture(initial, sourceRows) {
  const docs = new Map([[filename, JSON.stringify(initial)]]), versions = new Map(), calls = [];
  const podFetch = async (url, init = {}) => {
    const file = url.slice(base.length), version = versions.get(file) || 1;
    if (init.method === 'PUT') {
      if (docs.has(file) && init.headers['If-Match'] !== `"${version}"` || !docs.has(file) && init.headers['If-None-Match'] !== '*') return new Response(null, { status: 412 });
      docs.set(file, Buffer.from(init.body).toString()); versions.set(file, version + 1);
      return new Response(null, { status: 205 });
    }
    return docs.has(file) ? new Response(docs.get(file), { headers: { etag: `"${version}"` } }) : new Response(null, { status: 404 });
  };
  const fetcher = async url => {
    const params = new URL(url).searchParams; calls.push(params);
    const available = sourceRows.filter(r => Date.parse(r.measured_at) > Date.parse(params.get('after')) && Date.parse(r.measured_at) < Date.parse(params.get('before'))).sort((a, b) => Date.parse(a.measured_at) - Date.parse(b.measured_at));
    const cursor = params.get('retrieve_after'), start = cursor ? available.findIndex(r => r.id === cursor) + 1 : 0;
    const body = available.slice(start, start + 100);
    return Response.json({ ok: true, body, ...(body.length ? { retrieve_after_id: body.at(-1).id } : {}) });
  };
  const plan = (extra = {}) => prepareBicycle({ source, sourceSecret: 'test-secret', podFetch, targetBase: base, now, fetcher, pageDelayMs: 0, ...extra });
  return { docs, calls, podFetch, fetcher, plan };
}

test('paginated historical data fills gaps and simultaneous readings without changing any old objects', async () => {
  const old = [reading('a0', '2026-10-19T00:00:00Z'), reading('a1', '2026-10-20T12:00:00Z')];
  const rows = Array.from({ length: 250 }, (_, i) => reading((i + 256).toString(16), new Date(Date.parse('2026-10-20T13:00:00Z') + i * 60000).toISOString()));
  rows.push(reading('b0', '2026-10-20T08:00:00Z'), reading('b1', old[1].measured_at), { ...old[1], data: { keep: 'changed upstream' } });
  const f = fixture(old, rows), plan = await f.plan();
  assert(f.calls.some(p => p.has('retrieve_after')));
  assert.equal(plan.at(-1).path, BICYCLE_STATE_FILE);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'bicycle-backfill-'));
  try {
    for (const op of plan) await writeImportResource(f.podFetch, base, op, directory);
    const after = JSON.parse(f.docs.get(filename));
    assert.deepEqual(after.slice(0, old.length), old);
    assert.equal(after.length, old.length + 252);
    assert.equal(new Set(after.map(r => r.id)).size, after.length);
    const repeat = await f.plan();
    const merged = mergeHistory(after, repeat[0].rows, ['measured_at'], ['id'], { allowHistorical: true });
    assert.equal(merged.added, 0);
    assert.deepEqual(merged.rows, after);
    assert((await fs.readdir(directory)).some(f => f.endsWith('.before')));
  } finally { await fs.rm(directory, { recursive: true }); }
});

test('page budget persists a cursor and resumes a fixed window without falsely advancing coverage', async () => {
  const old = [reading('a0', '2026-10-20T12:00:00Z')];
  const rows = Array.from({ length: 4850 }, (_, i) => reading((i + 256).toString(16), new Date(Date.parse('2026-10-20T13:00:00Z') + i * 1000).toISOString()));
  const f = fixture(old, rows), first = await f.plan();
  const checkpoint = JSON.parse(first.at(-1).data).counters[device.id];
  assert.equal(checkpoint.liveUntil, old[0].measured_at.replace('Z', '.000Z'));
  assert(checkpoint.livePage.cursor);
  assert.equal(first[0].rows.length, 4800);
  f.docs.set(BICYCLE_STATE_FILE, first.at(-1).data.toString());
  f.docs.set(filename, JSON.stringify([...old, ...first[0].rows]));
  const second = await f.plan();
  assert.equal(second[0].rows.length, 50);
  const after = JSON.parse(second.at(-1).data).counters[device.id];
  assert.equal(after.livePage, null);
  assert.equal(after.liveUntil, now.toISOString());
});

test('source failure, invalid cursor, ignored time bounds and invalid stored JSON produce no plan or Pod writes', async () => {
  const old = [reading('a0', '2026-10-20T12:00:00Z')];
  const f = fixture(old, []);
  for (const fetcher of [
    async () => new Response(null, { status: 401 }),
    async () => Response.json({ ok: true, body: [reading('b0', '2026-10-20T13:00:00Z')], retrieve_after_id: 'https://evil.example' }),
    async () => Response.json({ ok: true, body: [reading('b0', '2020-01-01T00:00:00Z')] }),
    async () => Response.json({ ok: true, body: [reading('b0', '2026-10-20T13:00:00Z')], retrieve_after_id: 'b0' })
  ]) await assert.rejects(f.plan({ fetcher }));
  assert.equal(f.docs.get(filename), JSON.stringify(old));
  assert(!f.docs.has(BICYCLE_STATE_FILE));
  f.docs.set(filename, 'broken'); await assert.rejects(f.plan());
});

test('a failed checkpoint write retries safely after arrays have already been saved', async () => {
  const old = [reading('a0', '2026-10-20T12:00:00Z')], incoming = reading('b0', '2026-10-21T00:00:00Z');
  const f = fixture(old, [incoming]), first = await f.plan();
  f.docs.set(filename, JSON.stringify([...old, incoming]));
  // The next preparation starts from durable data if no checkpoint was committed.
  const retry = await f.plan();
  assert.equal(retry.bicycleResult.added, 0);
  assert.deepEqual(JSON.parse(f.docs.get(filename)).slice(0, old.length), old);
  assert(first[0].allowHistorical);
});

test('older records remain opt-in for the other import providers', () => {
  const old = [reading('a0', '2026-10-21T00:00:00Z')], late = reading('a1', '2026-10-20T00:00:00Z');
  assert.equal(mergeHistory(old, [late], ['measured_at'], ['id']).added, 0);
  assert.equal(mergeHistory(old, [late], ['measured_at'], ['id'], { allowHistorical: true }).added, 1);
  assert.equal(filename, 'bicycle_Bachstrasse_768bdf5f-6848-4350-aa31-3b2f1893318b.json');
  assert.throws(() => validateSource('bicycle', { windowHours: 1, overlapMinutes: 60 }));
  for (const provider of ['bicycle', 'udsp', 'wuppertal-climate']) assert.deepEqual(importTemplates().find(t => t.id === provider).defaultSchedule, { kind: 'interval', seconds: 600 });
});
