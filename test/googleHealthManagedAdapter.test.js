import test from 'node:test';
import assert from 'node:assert/strict';
import { runGoogleHealthManagedImport, googleHealthSyncWindow } from '../src/googleHealthManagedAdapter.js';
const row = { provider: 'personal-google-health', ownerWebId: 'https://pod.example/alice/profile/card#me', targetBase: 'https://pod.example/alice/health/' };
const deps = () => ({
  podFetch: async () => {}, authorizationStore: { accessToken: async () => 'hidden-token' },
  clientSecret: 'secret', backupDir: '/tmp/health-backup', now: Date.parse('2026-10-28T12:03:00Z'),
});
test('window uses previous 24 hours aligned to five minutes', () => {
  assert.deepEqual(googleHealthSyncWindow(Date.parse('2026-10-28T12:03:00Z')), {
    startTime: '2026-10-27T12:00:00.000Z', endTime: '2026-10-28T12:00:00.000Z',
  });
});
test('adapter uses only validated merge operations and returns import statistics', async () => {
  const writes = [];
  const result = await runGoogleHealthManagedImport(row, {
    ...deps(), prepare: async ({ startTime, endTime }) => {
      assert.equal(startTime, '2026-10-27T12:00:00.000Z');
      assert.equal(endTime, '2026-10-28T12:00:00.000Z');
      return [{ op: 'merge-health-turtle', metric: 'steps', path: 'stepsIntervals.ttl', type: 'text/turtle', intervals: [{ value: 10 }] }];
    },
    podFetch: async () => { throw Error("No container permissions are required"); },
    write: async (_fetch, _base, op) => { writes.push(op.path); return { changed: true, added: 1 }; },
  });
  assert.deepEqual(writes, ['stepsIntervals.ttl']);
  assert.equal(result.changed, 1);
});
test('foreign target and malicious write plans fail before Pod changes', async () => {
  let touched = 0;
  const opts = {
    ...deps(), prepare: async () => [{ op: 'merge-health-turtle', metric: 'steps', path: '../private/secret.ttl', type: 'text/turtle', intervals: [{}] }],
    ensureBase: async () => { touched++; }, write: async () => { touched++; },
  };
  await assert.rejects(runGoogleHealthManagedImport({ ...row, targetBase: 'https://pod.example/bob/health/' }, opts));
  await assert.rejects(runGoogleHealthManagedImport(row, opts), /Invalid Google Health sync operations/);
  assert.equal(touched, 0);
});
test('empty plan does not create a Pod container', async () => {
  const result = await runGoogleHealthManagedImport(row, {
    ...deps(), prepare: async () => [],
    ensureBase: async () => { throw Error('Must not touch Pod'); },
  });
  assert.equal(result.files, 0);
});
test('Google data preparation failure does not touch Pod', async () => {
  await assert.rejects(runGoogleHealthManagedImport(row, {
    ...deps(), prepare: async () => { throw Error('Google request failed'); },
    ensureBase: async () => { throw Error('Must not touch Pod'); },
  }), /Google request failed/);
});
