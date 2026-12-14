import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { mergeHistory, targetUrl, writeImportResource } from '../src/importStorage.js';
import { nextRun, validateImport, ImportStore, ManagedImports } from '../src/managedImports.js';
const owner = 'https://pod.example/alice/profile/card#me';
const row = {
  id: 'udsp',
  provider: 'udsp',
  ownerWebId: owner,
  operators: ['https://pod.example/admin/profile/card#me'],
  enabled: false,
  activated: false,
  targetBase: 'https://pod.example/alice/public/',
  schedule: {
    kind: 'daily',
    at: '10:03'
  }
};
test('UTC schedules survive day changes; invalid frequencies fail', () => {
  assert.equal(nextRun(row.schedule, '2026-10-20T10:04:00Z'), '2026-10-21T10:03:00.000Z');
  assert.equal(nextRun({
    kind: 'interval',
    seconds: 3600
  }, '2026-10-20T10:04:00Z'), '2026-10-20T11:04:00.000Z');
  assert.throws(() => nextRun({
    kind: 'interval',
    seconds: 0
  }, new Date()));
});
test('Test imports cannot escape their owner or test namespace', () => {
  assert.throws(() => validateImport(row, 'test'));
  assert.doesNotThrow(() => validateImport({
    ...row,
    targetBase: 'https://pod.example/alice/connections/test/imports/'
  }, 'test'));
  for (const bad of ['../x', 'a/../../x', '/x', 'a/%2e%2e/x', 'a%2fb/../x', '//evil.example/x', 'a\\x', 'a%252fb']) assert.throws(() => targetUrl(row.targetBase, bad));
});

test('existing providers cannot access the health directory', () => {
  const healthTarget = 'https://pod.example/alice/health/';

  // Existing providers must remain inside their namespace.
  assert.throws(
    () => validateImport({
      ...row,
      targetBase: healthTarget,
    }, 'test'),
    /Import target is outside its Pod namespace/
  );

  // A similar-looking directory must not bypass validation.
  assert.throws(
    () => validateImport({
      ...row,
      targetBase: 'https://pod.example/alice/health-backup/',
    }, 'test'),
    /Import target is outside its Pod namespace/
  );

  // The existing allowed namespace must continue to work.
  assert.doesNotThrow(
    () => validateImport({
      ...row,
      targetBase: 'https://pod.example/alice/connections/test/imports/',
    }, 'test')
  );
});

test('history keeps old records byte-equivalent as objects and only adds new IDs/times', () => {
  const old = [{
    id: '1',
    time: '2026-10-19T00:00:00Z',
    extra: 'keep'
  }, {
    id: '2',
    time: '2026-10-20T00:00:00Z'
  }];
  const result = mergeHistory(old, [old[1], {
    id: '3',
    time: '2026-10-20T01:00:00Z'
  }], ['time'], ['id']);
  assert.deepEqual(result.rows.slice(0, 2), old);
  assert.equal(result.added, 1);
  assert.throws(() => mergeHistory({
    entries: []
  }, [], [], []));
  assert.throws(() => mergeHistory([], [{
    id: 'x'
  }], ['time'], ['id']));
});
test('encrypted credentials never appear in authorized lists; unrelated accounts cannot edit or activate takeover', () => {
  process.env.WORKER_DB_SECRET = 'fixture-key-'.repeat(6);
  const store = new ImportStore(':memory:');
  try {
    store.seed(row, {
      clientSecret: 'private fixture'
    });
    assert.equal(store.list('https://evil.example/me').length, 0);
    assert.equal(JSON.stringify(store.list(owner)).includes('private fixture'), false);
    assert.equal(JSON.stringify(store.list(owner)).includes('credentials'), false);
    assert.throws(() => store.update(row.id, 'https://evil.example/me', {
      enabled: false,
      schedule: row.schedule
    }));
    assert.throws(() => store.update(row.id, owner, {
      enabled: true,
      schedule: row.schedule
    }));
  } finally {
    store.close();
  }
});
test('conditional writes handle CSS 205 and preserve history during concurrent changes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'import-storage-'));
  let body = Buffer.from('[{"id":"1","time":"2026-10-19T00:00:00Z"}]'),
    version = 1,
    conflict = true;
  const before = JSON.parse(body);
  const fetcher = async (url, init = {}) => {
    if (init.method === 'PUT') {
      assert.equal(init.headers['If-Match'], '"' + version + '"');
      if (conflict) {
        conflict = false;
        body = Buffer.from(JSON.stringify([...JSON.parse(body), {
          id: '2',
          time: '2026-10-20T00:00:00Z'
        }]));
        version++;
        return new Response(null, {
          status: 412
        });
      }
      body = Buffer.from(init.body);
      version++;
      return new Response(null, {
        status: 205
      });
    }
    return new Response(body, {
      headers: {
        etag: '"' + version + '"'
      }
    });
  };
  try {
    const result = await writeImportResource(fetcher, row.targetBase, {
      op: 'append',
      path: 'sensor.json',
      rows: [{
        id: '3',
        time: '2026-10-20T01:00:00Z'
      }],
      timestampFields: ['time'],
      keyFields: ['id']
    }, dir);
    assert.equal(result.added, 1);
    assert.deepEqual(JSON.parse(body)[0], before[0]);
    assert.equal(JSON.parse(body).length, 3);
    assert((await fs.readFile(path.join(dir, 'manifest.jsonl'), 'utf8')).includes('sha256'));
  } finally {
    await fs.rm(dir, {
      recursive: true
    });
  }
});
test('invalid existing JSON and missing ETag never get overwritten', async () => {
  let writes = 0;
  for (const value of ['broken', '{}']) {
    await assert.rejects(writeImportResource(async (_, init = {}) => {
      if (init.method === 'PUT') writes++;
      return new Response(value, {
        headers: {
          etag: '"a"'
        }
      });
    }, row.targetBase, {
      op: 'append',
      path: 'sensor.json',
      rows: [],
      timestampFields: [],
      keyFields: []
    }, '/tmp/no-backup-needed'));
  }
  assert.equal(writes, 0);
});

test('each import closes its Solid session after success and failure', async () => {
  process.env.WORKER_DB_SECRET = 'fixture-key-'.repeat(6);
  for (const fail of [false, true]) {
    const store = new ImportStore(':memory:');
    let loggedOut = 0;
    store.seed({...row, activated: true}, {clientId:'fixture',clientSecret:'fixture',issuer:'https://pod.example'});
    const supervisor = new ManagedImports({store,
      sessionFactory: () => ({info:{webId:owner},login:async()=>{},fetch:async()=>{},logout:async()=>{loggedOut++;}}),
      runner: async () => {if(fail)throw Error('Source returned HTTP 503.');return {files:1,changed:0,added:0};}
    });
    try {
      const result = await supervisor.run(row.id, owner, {allowPaused:true});
      assert.equal(result.status, fail?'failed':'success');
      assert.equal(loggedOut, 1);
      assert.equal(store.get(row.id).leaseUntil, 0);
    } finally { store.close(); }
  }
});

test('Google Health target validation remains isolated', () => {
  const ownerWebId =
    'https://pod.example/alice/profile/card#me';

  const healthTarget =
    'https://pod.example/alice/health/';

  // The unfinished provider must still be rejected.
  assert.throws(
    () => validateImport({
      ...row,
      provider: 'personal-google-health',
      ownerWebId,
      targetBase: healthTarget,
    }, 'test'),
    /Invalid import definition/
  );

  // Existing providers must not gain access to /health/.
  assert.throws(
    () => validateImport({
      ...row,
      ownerWebId,
      targetBase: healthTarget,
    }, 'test'),
    /Import target is outside its Pod namespace/
  );
});

test('a blocked owner or outstanding lease does not starve other due imports', async () => {
  const due = ['blocked', 'leased', 'raced', 'ready'].map(id => ({
    ...row, id, ownerWebId: `https://pod.example/${id}/profile/card#me`,
    enabled: true, activated: true,
    targetBase: `https://pod.example/${id}/public/`,
    leaseUntil: id === 'leased' ? Date.now() + 60000 : 0,
    state: { nextRunAt: '2000-01-01' }
  }));
  const claimed = [], executed = [];
  const scheduler = new ManagedImports({ store: {
    all: () => due, get: id => due.find(item => item.id === id), allowed: () => true,
    claim: id => { claimed.push(id); return id !== 'raced'; },
  } });
  scheduler.resourceMoves = { blocked: owner => owner === due[0].ownerWebId };
  scheduler.execute = async item => { executed.push(item.id); return { status: 'success' }; };
  await scheduler.tick();
  assert.deepEqual(claimed, ['raced', 'ready']);
  assert.deepEqual(executed, ['ready']);
});
