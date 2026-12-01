import test from 'node:test';
import assert from 'node:assert/strict';

// Each Node test file runs in its own process; configure the test service before import.
process.env.GOOGLE_HEALTH_MANAGED_ENABLED = 'true';
process.env.WORKER_WEBID = 'https://pod.example/service/profile/card#me';
process.env.WORKER_OIDC_ISSUER = 'https://pod.example';
process.env.WORKER_CLIENT_ID = 'test-service-id';
process.env.WORKER_CLIENT_SECRET = 'test-service-secret';

const { ImportStore, ManagedImports } = await import('../src/managedImports.js');
const { provisionGoogleHealthImport, googleHealthImportId } = await import('../src/googleHealthProvisioning.js');
const { config } = await import('../src/config.js');
const owner = 'https://pod.example/alice/profile/card#me';
const other = 'https://pod.example/bob/profile/card#me';

const setup = () => {
  const store = new ImportStore(':memory:');
  const imports = new ManagedImports({store, authorizationStore: {read: webId => webId === owner ? {connected: true} : null}, googleClientSecret: 'test-google-secret'});
  return {store, imports};
};

test('self-service health provisioning is per-owner, idempotent and starts paused', () => {
  const {store, imports} = setup();
  try {
    const first = provisionGoogleHealthImport({imports, ownerWebId: owner});
    assert.equal(first.id, googleHealthImportId(owner));
    assert.equal(first.created, true);
    assert.equal(first.enabled, false);
    const row = store.get(first.id);
    assert.equal(row.targetBase, 'https://pod.example/alice/health/');
    assert.equal(row.credentialSource, 'worker-service');
    assert.equal(row.credentials, undefined);
    assert.deepEqual(row.operators, []);
    assert.equal(row.activated, true);
    assert.equal(store.all().length, 1);
    assert.equal(provisionGoogleHealthImport({imports, ownerWebId: owner}).created, false);
    assert.throws(() => provisionGoogleHealthImport({imports, ownerWebId: other}), /Connect Google/);
  } finally {store.close();}
});

test('health Import session uses only the configured service identity, not a user secret', async () => {
  const {store, imports} = setup();
  try {
    const {id} = provisionGoogleHealthImport({imports, ownerWebId: owner});
    let login, ran = false;
    imports.sessionFactory = () => ({
      info: {webId: config.workerWebId},
      login: async creds => {login = creds;},
      fetch: async () => {}, logout: async () => {},
    });
    imports.runner = async (row) => {ran = true; assert.equal(row.ownerWebId, owner); return {files: 0};};
    store.update(id, owner, {enabled: true, schedule: {kind: 'interval', seconds: 600}});
    const state = await imports.run(id, owner);
    assert.equal(state.status, 'success');
    assert.equal(ran, true);
    assert.equal(login.clientId, config.workerClientId);
    assert.equal(login.clientSecret, config.workerClientSecret);
    assert.equal(login.oidcIssuer, config.workerOidcIssuer);
  } finally {store.close();}
});

test('mismatched Worker session identity blocks a managed Google Health run', async () => {
  const {store, imports} = setup();
  try {
    const {id} = provisionGoogleHealthImport({imports, ownerWebId: owner});
    let ran = false;
    imports.sessionFactory = () => ({
      info: {webId: owner}, // wrong: pretending to be the user must not pass
      login: async () => {}, fetch: async () => {}, logout: async () => {},
    });
    imports.runner = async () => {ran = true;};
    store.update(id, owner, {enabled: true, schedule: {kind: 'interval', seconds: 600}});
    const state = await imports.run(id, owner);
    assert.equal(state.status, 'failed');
    assert.equal(ran, false);
  } finally {store.close();}
});
