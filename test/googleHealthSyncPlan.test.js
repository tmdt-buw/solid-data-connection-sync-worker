import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareGoogleHealthSync } from '../src/googleHealthSyncPlan.js';

const window = { startTime: '2026-10-28T10:00:00.000Z', endTime: '2026-10-28T10:05:00.000Z' };
const options = { ...window, ownerWebId: 'https://pod.example/alice/profile/card#me',
  authorizationStore: { accessToken: async () => 'synthetic-access' }, clientSecret: 'synthetic' };
const fields = [ { steps: { countSum: '120' } }, { totalCalories: { kcalSum: 23.5 } },
  { heartRate: { beatsPerMinuteAvg: 80, beatsPerMinuteMin: 70, beatsPerMinuteMax: 90 } } ];
test('reads only the three v4 rollups and returns deduplicated five-minute Pod updates', async () => {
  const calls = [];
  const operations = await prepareGoogleHealthSync({ ...options, fetcher: async (url, init) => {
    const index = calls.push(url) - 1;
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer synthetic-access');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body).range, window);
    const point = { ...window, ...fields[index] };
    return Response.json({ rollupDataPoints: [point, point] });
  } });
  assert.deepEqual(calls, ['steps','total-calories','heart-rate'].map(type => 'https://health.googleapis.com/v4/users/me/dataTypes/' + type + '/dataPoints:rollUp'));
  assert.deepEqual(operations.map(op => op.intervals.length), [1,1,1]);
  assert.deepEqual(operations[2].intervals[0], { ...window, averageHeartRate: 80, maxHeartRate: 90, minHeartRate: 70 });
  assert.ok(!JSON.stringify(operations).includes('synthetic-access'));
});
test('empty Google results do not schedule any Pod writes', async () => {
  assert.deepEqual(await prepareGoogleHealthSync({ ...options, fetcher: async () => Response.json({}) }), []);
});
test('rejects short windows, conflicting data, misplaced points, incomplete metrics and provider failures', async () => {
  await assert.rejects(prepareGoogleHealthSync({ ...options, endTime: '2026-10-28T10:01:00Z' }), /window/);
  const a = { ...window, ...fields[0] };
  for (const points of [[a, { ...window, steps: { countSum: '3' } }], [{ ...a, endTime: '2026-10-28T10:10:00Z' }], [{ ...a, steps: { countSum: '-5' } }]]) {
    await assert.rejects(prepareGoogleHealthSync({ ...options, fetcher: async () => Response.json({ rollupDataPoints: points }) }));
  }
  await assert.rejects(prepareGoogleHealthSync({ ...options, fetcher: async () => new Response(null, {status:503}) }), /503/);
});
