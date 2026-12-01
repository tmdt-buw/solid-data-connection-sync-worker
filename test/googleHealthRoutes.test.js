import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { GoogleHealthAuthorizationStore } from '../src/googleHealthAuthorizationStore.js';
import { registerGoogleHealthRoutes } from '../src/googleHealthRoutes.js';

const owner = 'https://pod.example/alice/profile/card#me';
const digest = s => createHash('sha256').update(s).digest('hex');
const tokenFetcher = async () => ({ok:true,text:async()=>JSON.stringify({access_token:'A',refresh_token:'R',expires_in:3600})});

test('browser binding requires correct nonce and single-use state', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gh-routes-'));
  const old=process.env.WORKER_DB_SECRET;
  process.env.WORKER_DB_SECRET='0123456789abcdef0123456789abcdef0123456789abcdef';
  try {
    const store=new GoogleHealthAuthorizationStore(path.join(dir,'oauth.sqlite'));
    const nonce='x'.repeat(43);
    const {state}=store.begin({ownerWebId:owner,clientId:'client',redirectUri:'https://worker.example/google-health/callback',browserNonceHash:digest(nonce)});
    await assert.rejects(store.completeBound({state,code:'code',browserNonceHash:digest('y'.repeat(43)),fetcher:tokenFetcher}),/browser mismatch/);
    assert.equal(store.read(owner),null);
    assert.deepEqual(await store.completeBound({state,code:'code',browserNonceHash:digest(nonce),fetcher:tokenFetcher}),{ownerWebId:owner,connected:true});
    await assert.rejects(store.completeBound({state,code:'code',browserNonceHash:digest(nonce),fetcher:tokenFetcher}),/already used/);
    store.close();
  } finally {
    if(old===undefined)delete process.env.WORKER_DB_SECRET; else process.env.WORKER_DB_SECRET=old;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

test('routes remain disabled unless configured and reject insecure redirects', () => {
  const app={get(){throw Error('not registered')},post(){throw Error('not registered')}};
  assert.equal(registerGoogleHealthRoutes(app,{readOnly:true,clientId:'x',redirectUri:'https://worker.example/google-health/callback'}),null);
  assert.equal(registerGoogleHealthRoutes(app,{}),null);
  assert.throws(()=>registerGoogleHealthRoutes(app,{clientId:'x',redirectUri:'http://worker.example/google-health/callback'}),/requires HTTPS/);
});


test('localhost OAuth callback is accepted only on the designated local port', () => {
  // Avoid constructing a database: the mock registration is allowed and no state is persisted here.
  const app = { get() {}, post() {} };
  const store = { begin() {}, read() {}, disconnect() {} };
  assert.equal(registerGoogleHealthRoutes(app, {
    clientId: 'test-client', redirectUri: 'http://localhost:8088/google-health/callback',
    authorizationStore: store,
  }), store);
  for (const url of [
    'http://127.0.0.1:8088/google-health/callback',
    'http://localhost:8089/google-health/callback',
    'http://worker.example/google-health/callback',
  ]) {
    assert.throws(() => registerGoogleHealthRoutes(app, {
      clientId: 'test-client', redirectUri: url, authorizationStore: store,
    }), /requires HTTPS/);
  }
});


test('callback closes only its own window and never forwards OAuth secrets', async () => {
  const routes = new Map();
  const app = { get(path, handler) { routes.set(path, handler); }, post() {} };
  const calls = [], cancellations = [];
  const store = { async completeBound(value) { calls.push(value); }, cancelBound(value) { cancellations.push(value); }, begin() {}, read() {}, disconnect() {} };
  registerGoogleHealthRoutes(app, { clientId: 'test', redirectUri: 'http://localhost:8088/google-health/callback', authorizationStore: store });
  const callback = routes.get('/google-health/callback');
  const invoke = async (query, cookieValue = 'x'.repeat(43)) => {
    const headers = {};
    const res = { set(k,v) { headers[k] = v; return this; }, status(code) { this.code = code; return this; }, type(type) { this.contentType = type; return this; }, send(body) { return { status: this.code, body, headers, type: this.contentType }; } };
    return callback({ protocol: 'http', get: name => name === 'host' ? 'localhost:8088' : '__Host-google-health-oauth=' + cookieValue, query }, res);
  };
  const success = await invoke({ state: 'state', code: 'secret-code', returnUri: 'https://evil.example' });
  assert.equal(success.status, 200);
  assert.equal(success.type, 'html');
  assert.match(success.body, /window\.close\(\)/);
  assert.doesNotMatch(success.body, /secret-code|evil\.example|window\.opener|localhost:8080/);
  assert.equal(success.headers['Referrer-Policy'], 'no-referrer');
  assert.match(success.headers['Content-Security-Policy'], /script-src 'nonce-/);
  assert.equal(calls.length, 1);
  const denied = await invoke({ error: 'access_denied', state: 'state' });
  assert.equal(denied.status, 400);
  assert.match(denied.body, /window\.close\(\)/);
  assert.equal(cancellations.length, 1);
  const unbound = await invoke({ state: 'state', code: 'secret-code' }, 'invalid');
  assert.equal(unbound.status, 400);
  assert.equal(calls.length, 1);
  assert.equal(cancellations.length, 1);
});

test('attempt status is authenticated, owner-bound and contains no OAuth tokens', () => {
  const routes = new Map();
  const calls = [];
  const store = { read: () => ({ accessToken: 'secret' }), attemptStatus: (webId, attemptId) => { calls.push([webId, attemptId]); return 'pending'; } };
  registerGoogleHealthRoutes({ get(p,h) { routes.set(p,h); }, post() {} }, { clientId: 'test', redirectUri: 'http://localhost:8088/google-health/callback', authorizationStore: store });
  const handler = routes.get('/participants/google-health/status');
  const attemptId = 'a'.repeat(64);
  const invoke = (authenticatedWebId, query) => handler({ authenticatedWebId, query }, { set() { return this; }, status(code) { this.code = code; return this; }, json(body) { return { code: this.code || 200, body }; } });
  assert.equal(invoke(undefined, { webId: owner, attemptId }).code, 401);
  assert.equal(invoke(owner, { webId: 'https://other.example/#me', attemptId }).code, 401);
  assert.equal(invoke(owner, { webId: owner, attemptId: 'invalid' }).code, 400);
  assert.deepEqual(invoke(owner, { webId: owner, attemptId }), { code: 200, body: { connected: true, attempt: 'pending' } });
  assert.deepEqual(calls, [[owner, attemptId]]);
});

test('persisted attempt outcomes require the initiating owner and browser binding', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-attempts-'));
  const old = process.env.WORKER_DB_SECRET;
  process.env.WORKER_DB_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
  let store;
  try {
    const db = path.join(dir, 'oauth.sqlite');
    store = new GoogleHealthAuthorizationStore(db);
    const nonce = 'x'.repeat(43), browserNonceHash = digest(nonce);
    const start = () => store.begin({ ownerWebId: owner, clientId: 'client', redirectUri: 'https://worker.example/google-health/callback', browserNonceHash });
    const first = start();
    assert.equal(store.attemptStatus(owner, first.attemptId), 'pending');
    assert.equal(store.attemptStatus('https://other.example/#me', first.attemptId), 'unknown');
    assert.throws(() => store.cancelBound({ state: first.state, browserNonceHash: digest('y'.repeat(43)) }), /browser mismatch/);
    assert.equal(store.attemptStatus(owner, first.attemptId), 'pending');
    store.cancelBound({ state: first.state, browserNonceHash });
    assert.equal(store.attemptStatus(owner, first.attemptId), 'failed');
    await assert.rejects(store.completeBound({ state: first.state, code: 'code', browserNonceHash, fetcher: tokenFetcher }), /already used/);
    const second = start();
    await store.completeBound({ state: second.state, code: 'code', browserNonceHash, fetcher: tokenFetcher });
    assert.equal(store.attemptStatus(owner, second.attemptId), 'connected');
    store.close(); store = new GoogleHealthAuthorizationStore(db);
    assert.equal(store.attemptStatus(owner, second.attemptId), 'connected');
    const third = start();
    await assert.rejects(store.completeBound({ state: third.state, code: 'code', browserNonceHash, fetcher: async () => ({ ok: false, status: 400 }) }));
    assert.equal(store.attemptStatus(owner, third.attemptId), 'failed');
    store.disconnect(owner);
    assert.equal(store.attemptStatus(owner, second.attemptId), 'unknown');
  } finally {
    store?.close();
    if (old === undefined) delete process.env.WORKER_DB_SECRET; else process.env.WORKER_DB_SECRET = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
