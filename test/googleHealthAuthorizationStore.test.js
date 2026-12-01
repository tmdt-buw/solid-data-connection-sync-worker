import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { GoogleHealthAuthorizationStore } from '../src/googleHealthAuthorizationStore.js';

const owner = 'https://pod.example/alice/profile/card#me';
const fake = response => ({ ok: true, text: async () => JSON.stringify(response) });

test('OAuth pending state is encrypted, one-time, and access tokens persist encrypted across restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-auth-'));
  const filename = path.join(dir, 'oauth.sqlite');
  const old = process.env.WORKER_DB_SECRET;
  process.env.WORKER_DB_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
  try {
    let store = new GoogleHealthAuthorizationStore(filename);
    const auth = store.begin({ ownerWebId: owner, clientId: 'test-client', redirectUri: 'https://worker.example/callback' });
    assert.ok(new URL(auth.authorizationUrl).searchParams.get('state') === auth.state);
    assert.equal(auth.verifier, undefined);
    const rows = store.db.prepare('SELECT * FROM google_health_oauth_pending').all();
    assert.equal(rows.length, 1);
    assert.ok(!JSON.stringify(rows).includes(auth.state));
    assert.ok(!JSON.stringify(rows).includes('test-client'));
    const result = await store.complete({ expectedOwnerWebId: owner, state: auth.state, code: 'authorization-code', fetcher: async () => fake({ access_token: 'SECRET_ACCESS', refresh_token: 'SECRET_REFRESH', expires_in: 3600 }) });
    assert.deepEqual(result, { ownerWebId: owner, connected: true });
    assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM google_health_oauth_tokens').all()).includes('SECRET_REFRESH'));
    await assert.rejects(store.complete({ expectedOwnerWebId: owner, state: auth.state, code: 'another-code', fetcher: async () => { throw Error('should not run'); } }), /expired or already used/);
    store.close();
    store = new GoogleHealthAuthorizationStore(filename);
    assert.equal(await store.accessToken({ ownerWebId: owner }), 'SECRET_ACCESS');
    const refreshed = await store.accessToken({ ownerWebId: owner, now: Date.now() + 3601_000, fetcher: async () => fake({ access_token: 'NEW_ACCESS', expires_in: 3600 }) });
    assert.equal(refreshed, 'NEW_ACCESS');
    assert.equal(store.read(owner).refreshToken, 'SECRET_REFRESH');
    store.disconnect(owner);
    assert.equal(store.read(owner), null);
    store.close();
  } finally {
    if (old === undefined) delete process.env.WORKER_DB_SECRET; else process.env.WORKER_DB_SECRET = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('expired OAuth state cannot be exchanged', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-expired-'));
  const old = process.env.WORKER_DB_SECRET;
  process.env.WORKER_DB_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
  try {
    const store = new GoogleHealthAuthorizationStore(path.join(dir, 'oauth.sqlite'));
    const auth = store.begin({ ownerWebId: owner, clientId: 'test-client', redirectUri: 'https://worker.example/callback', now: 1000 });
    await assert.rejects(store.complete({ expectedOwnerWebId: owner, state: auth.state, code: 'code', now: 1000 + 600001, fetcher: async () => { throw Error('should not run'); } }), /expired or already used/);
    store.close();
  } finally {
    if (old === undefined) delete process.env.WORKER_DB_SECRET; else process.env.WORKER_DB_SECRET = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
