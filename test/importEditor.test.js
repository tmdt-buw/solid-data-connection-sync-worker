import test from 'node:test';
import assert from 'node:assert/strict';
import { ImportStore, ManagedImports, registerImportRoutes } from '../src/managedImports.js';
import { ImportEditor } from '../src/importEditor.js';
import { validateSource, importTemplates } from '../src/importTemplates.js';
import { prepareImport } from '../src/importRunner.js';
import { openConnectionSecret } from '../src/connectionSecrets.js';
import { ensureImportBase } from '../src/importStorage.js';
const owner = 'https://pod.example/alice/profile/card#me',
  admin = 'https://pod.example/admin/profile/card#me';
const settings = {
  issuer: 'https://pod.example',
  clientId: 'private-id',
  clientSecret: 'private-password',
  sourceSecret: 'source-key'
};
const existing = {
  id: 'existing',
  provider: 'udsp',
  ownerWebId: owner,
  operators: [admin],
  targetBase: 'https://pod.example/alice/public/',
  enabled: true,
  activated: true,
  schedule: {
    kind: 'daily',
    at: '10:03'
  }
};
const operation = {
  op: 'append',
  path: 'sensor.json',
  rows: [{
    id: 'new',
    time: '2026-10-21T00:00:00Z',
    password: 'secret'
  }],
  timestampFields: ['time'],
  keyFields: ['id']
};
function fixture({
  write = true,
  prepare
} = {}) {
  process.env.WORKER_DB_SECRET = 'test-key-for-import-editor-'.repeat(3);
  const store = new ImportStore(':memory:');
  store.seed(existing, settings);
  const requests = [],
    sessions = [];
  const editor = new ImportEditor(new ManagedImports({
    store
  }), {
    prepare: prepare || (async () => [operation]),
    sessionFactory: () => {
      const session = {
        info: {
          webId: owner
        },
        login: async () => {},
        logout: async () => {
          session.closed = true;
        },
        fetch: async (url, init = {}) => {
          requests.push({
            url,
            method: init.method || 'GET'
          });
          assert(['GET', 'HEAD'].includes(init.method || 'GET'), 'preview must never write Pod data');
          return url === 'https://pod.example/alice/' ? new Response(null, {
            headers: {
              'WAC-Allow': write ? 'user="read write control"' : 'user="read"'
            }
          }) : new Response(null, {
            status: 404
          });
        }
      };
      sessions.push(session);
      return session;
    }
  });
  const draft = {
    name: 'New sensor import',
    provider: 'udsp',
    ownerWebId: owner,
    targetBase: 'https://pod.example/alice/connections/imports/new/',
    credentialImportId: 'existing',
    source: validateSource('udsp'),
    schedule: {
      kind: 'interval',
      seconds: 3600
    },
    enabled: true
  };
  return {
    store,
    editor,
    draft,
    requests,
    sessions
  };
}
async function finish(f, draft = f.draft, actor = owner, adminFlag = false, id) {
  const p = f.editor.begin(id, draft, actor, adminFlag);
  await f.editor.previews.get(p.id).task;
  return f.editor.read(p.id, actor, adminFlag);
}
test('all ten templates validate their legacy defaults and reject unsupported source settings', () => {
  assert.equal(importTemplates().length, 10);
  for (const template of importTemplates()) assert.doesNotThrow(() => validateSource(template.id));
  assert.throws(() => validateSource('udsp', {
    sourceUrl: 'http://127.0.0.1/private'
  }));
  assert.throws(() => validateSource('udsp', {
    sourceUrl: 'https://api.udsp.wuppertal.de/?auth=private'
  }));
  assert.throws(() => validateSource('openmeteo', {
    latitude: 100
  }));
  assert.throws(() => validateSource('bicycle', {
    devices: [{
      name: '../../bad',
      id: 'not-a-uuid'
    }]
  }));
  assert.throws(() => validateSource('uba', {
    shell: 'curl localhost'
  }));
});
test('preview is read-only, redacts samples, and creates no import until explicit save', async () => {
  const f = fixture(),
    before = JSON.stringify(f.store.all());
  try {
    const p = await finish(f);
    assert.equal(p.status, 'success');
    assert.equal(p.result.resources[0].sample[0].password, '[redacted]');
    assert.equal(JSON.stringify(f.store.all()), before);
    assert(f.sessions.every(s => s.closed));
    assert(f.requests.every(r => ['GET', 'HEAD'].includes(r.method)));
    const id = f.editor.save(p.id, owner, false),
      saved = f.store.get(id);
    assert(saved.enabled && saved.activated);
    assert.equal(saved.name, f.draft.name);
    assert.equal(saved.state.nextRunAt.length, 24);
    assert.equal(f.store.all().length, 2);
    assert.equal(JSON.parse(openConnectionSecret(saved.credentials, owner, 'import-' + id)).clientSecret, settings.clientSecret);
    assert(!JSON.stringify(f.store.list(owner)).includes(settings.clientSecret));
    assert.throws(() => f.editor.save(p.id, owner, false), /expired/);
  } finally {
    await f.editor.stop();
    f.store.close();
  }
});
test('cross-account and non-admin operators cannot reuse credentials, preview, or consume tokens', async () => {
  const f = fixture();
  try {
    assert.throws(() => f.editor.begin(null, f.draft, admin, false), /accessible/);
    assert.throws(() => f.editor.begin(null, {
      ...f.draft,
      ownerWebId: admin
    }, admin, true), /owner differs|namespace/);
    const p = await finish(f, f.draft, admin, true);
    assert.equal(p.status, 'success');
    assert.throws(() => f.editor.read(p.id, owner, false), /expired/);
    assert.throws(() => f.editor.save(p.id, admin, false), /accessible/);
    const id = f.editor.save(p.id, admin, true);
    assert.deepEqual(f.store.get(id).operators, [admin]);
  } finally {
    await f.editor.stop();
    f.store.close();
  }
});
test('failed source or insufficient Pod permissions cannot activate or save', async () => {
  for (const options of [{
    write: false
  }, {
    prepare: async () => {
      throw Error('https://provider/?auth=private-password');
    }
  }]) {
    const f = fixture(options);
    try {
      const p = await finish(f);
      assert.equal(p.status, 'failed');
      assert(!JSON.stringify(p).includes(settings.clientSecret));
      assert.throws(() => f.editor.save(p.id, owner, false), /expired/);
      assert.equal(f.store.all().length, 1);
      assert(f.sessions.every(s => s.closed));
    } finally {
      await f.editor.stop();
      f.store.close();
    }
  }
});
test('editing preserves identity, target, credentials and existing status; concurrent edits invalidate previews', async () => {
  const f = fixture();
  try {
    const draft = {
      ...f.draft,
      targetBase: existing.targetBase,
      credentialImportId: undefined
    };
    assert.throws(() => f.editor.begin(existing.id, {
      ...draft,
      targetBase: f.draft.targetBase
    }, owner, false), /must be preserved/);
    const p = await finish(f, draft, owner, false, existing.id);
    assert.equal(p.status, 'success');
    f.store.update(existing.id, owner, {
      enabled: false,
      schedule: existing.schedule
    });
    assert.throws(() => f.editor.save(p.id, owner, false), /changed since/);
    const second = await finish(f, {
      ...draft,
      enabled: false
    }, owner, false, existing.id);
    f.editor.save(second.id, owner, false);
    const saved = f.store.get(existing.id);
    assert.equal(saved.targetBase, existing.targetBase);
    assert.equal(saved.state.status, 'paused');
    assert.equal(JSON.parse(openConnectionSecret(saved.credentials, owner, 'import-' + saved.id)).clientSecret, settings.clientSecret);
    assert.equal(f.store.all().length, 1);
  } finally {
    await f.editor.stop();
    f.store.close();
  }
});
test('new imports cannot overlap existing targets or use private/untrusted issuers', () => {
  const f = fixture();
  try {
    assert.throws(() => f.editor.begin(null, {
      ...f.draft,
      targetBase: existing.targetBase + 'sub/'
    }, owner, false), /separate target/);
    assert.throws(() => f.editor.begin(null, {
      ...f.draft,
      credentials: {
        issuer: 'https://evil.example'
      }
    }, owner, false), /Unsupported/);
    assert.throws(() => f.editor.begin(null, {
      ...f.draft,
      credentials: {
        issuer: 'http://localhost:8080'
      }
    }, owner, false), /Unsupported/);
    assert.throws(() => f.editor.begin(null, {
      ...f.draft,
      targetBase: 'https://pod.example/alice/connections/%252e%252e/'
    }, owner, false), /target/);
  } finally {
    f.store.close();
  }
});
test('provider runner applies configured coordinates and stable filenames without changing defaults', async () => {
  const urls = [];
  const ops = await prepareImport('openmeteo', {
    source: {
      latitude: 52.5,
      longitude: 13.4,
      locationName: 'berlin'
    },
    fetcher: async url => {
      urls.push(new URL(url));
      return new Response('{"temperature":10}');
    }
  });
  assert.equal(ops.length, 2);
  assert(urls.every(u => u.searchParams.get('latitude') === '52.5' && u.searchParams.get('longitude') === '13.4'));
  assert(ops.every(op => op.path.includes('berlin')));
});
test('new target parents are created in order with create-only semantics; existing targets are untouched', async () => {
  const calls = [],
    containers = new Set(['https://pod.example/alice/']);
  const fetcher = async (url, init) => {
    calls.push({
      url,
      ...init
    });
    if (init.method === 'HEAD') return new Response(null, {
      status: containers.has(url) ? 200 : 404
    });
    assert.equal(init.headers['If-None-Match'], '*');
    containers.add(url);
    return new Response(null, {
      status: 201
    });
  };
  const base = 'https://pod.example/alice/connections/imports/new/';
  await ensureImportBase(fetcher, base, owner);
  assert.deepEqual(calls.filter(c => c.method === 'PUT').map(c => c.url), ['https://pod.example/alice/connections/', 'https://pod.example/alice/connections/imports/', base]);
  calls.length = 0;
  await ensureImportBase(fetcher, base, owner);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'HEAD');
  await assert.rejects(ensureImportBase(fetcher, 'https://pod.example/bob/', owner));
});
