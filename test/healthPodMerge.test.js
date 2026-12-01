import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeHealthTurtleResource } from '../src/healthPodMerge.js';
import { parseHealthIntervalsTurtle } from '../src/healthIntervalParser.js';
import { serializeHealthIntervals, serializeHeartRateIntervals } from '../src/healthIntervalSerializer.js';

const a = '2026-10-20T10:00:00.000Z';
const b = '2026-10-20T10:05:00.000Z';
const c = '2026-10-28T10:00:00.000Z';
const d = '2026-10-28T10:05:00.000Z';
const oldValue = { startTime: a, endTime: b, value: 100 };
const newValue = { startTime: c, endTime: d, value: 150 };
const op = (metric, intervals) => ({
  op: 'merge-health-turtle', metric,
  path: {steps:'stepsIntervals.ttl',calories:'caloriesIntervals.ttl',heartRate:'heartRateIntervals.ttl'}[metric],
  type: 'text/turtle', intervals,
});

test('steps history remains after merge and repeated sync is idempotent', () => {
  const before = serializeHealthIntervals([oldValue], 'steps');
  const result = mergeHealthTurtleResource(before, op('steps', [oldValue, newValue]));
  assert.deepEqual(parseHealthIntervalsTurtle(result.toString(), 'steps'), [oldValue, newValue]);
  assert.deepEqual(mergeHealthTurtleResource(result.toString(), op('steps', [newValue])), result);
});

test('calories and heart-rate merges preserve history', () => {
  for (const metric of ['calories', 'heartRate']) {
    const oldEntry = metric === 'heartRate'
      ? { startTime:a, endTime:b, averageHeartRate:80, maxHeartRate:100, minHeartRate:60 }
      : oldValue;
    const newEntry = metric === 'heartRate'
      ? { startTime:c, endTime:d, averageHeartRate:85, maxHeartRate:110, minHeartRate:65 }
      : newValue;
    const before = metric === 'heartRate'
      ? serializeHeartRateIntervals([oldEntry]) : serializeHealthIntervals([oldEntry], metric);
    const result = mergeHealthTurtleResource(before, op(metric, [newEntry]));
    assert.deepEqual(parseHealthIntervalsTurtle(result.toString(),metric), [oldEntry,newEntry]);
  }
});

test('404 represented as null, malformed existing content rejected', () => {
  const created = mergeHealthTurtleResource(null, op('steps', [newValue]));
  assert.deepEqual(parseHealthIntervalsTurtle(created.toString(),'steps'), [newValue]);
  assert.throws(() => mergeHealthTurtleResource('not Turtle', op('steps', [newValue])));
  assert.throws(() => mergeHealthTurtleResource(undefined, op('steps', [newValue])));
});

test('different values and overlapping times stop the merge', () => {
  const before = serializeHealthIntervals([oldValue], 'steps');
  assert.throws(() => mergeHealthTurtleResource(before, op('steps', [{...oldValue,value:200}])), /Conflicting/);
  assert.throws(() => mergeHealthTurtleResource(before, op('steps', [{startTime:'2026-10-20T10:03:00.000Z',endTime:'2026-10-20T10:08:00.000Z',value:10}])), /Overlapping/);
});

test('arbitrary output paths and unknown metrics are rejected', () => {
  assert.throws(() => mergeHealthTurtleResource(null,{...op('steps',[newValue]),path:'other.ttl'}), /Invalid health resource path/);
  assert.throws(() => mergeHealthTurtleResource(null,{...op('steps',[newValue]),metric:'unknown'}), /Invalid health resource path/);
  assert.throws(() => mergeHealthTurtleResource(null,{...op('steps',[newValue]),type:'application/json'}), /Invalid health merge payload/);
});
