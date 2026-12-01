import test from 'node:test';
import assert from 'node:assert/strict';
import { GoogleHealthAuthorizationStore } from '../src/googleHealthAuthorizationStore.js';
import { GOOGLE_HEALTH_READ_SCOPES } from '../src/googleHealthOAuth.js';
process.env.WORKER_DB_SECRET = 'test-secret-to-encrypt-test-only-credentials-32';
const ownerWebId = 'https://pod.example/test/profile/card#me';
const response = () => Response.json({ access_token:'new', refresh_token:'refresh', expires_in:3600 });
for (const stage of ['callback','refresh']) {
  test('disconnect while awaiting a Google ' + stage + ' keeps the account disconnected', async () => {
    const store = new GoogleHealthAuthorizationStore(':memory:');
    try {
      let resolve;
      const fetcher = () => new Promise(yes => { resolve = () => yes(response()); });
      const {state} = store.begin({ownerWebId,clientId:'test',redirectUri:'https://test.example/google-health/callback'});
      if (stage === 'refresh') store.save(ownerWebId,{accessToken:'old',refreshToken:'old',clientId:'test',expiresAt:0,scopes:GOOGLE_HEALTH_READ_SCOPES});
      const request = stage === 'callback' ? store.complete({state, code:'test', expectedOwnerWebId:ownerWebId, fetcher}) : store.accessToken({ownerWebId, fetcher});
      store.disconnect(ownerWebId);
      resolve();
      await assert.rejects(request, /cancelled|changed/);
      assert.equal(store.read(ownerWebId), null);
    } finally { store.close(); }
  });
}
