
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  serializeHealthIntervals,
  serializeHeartRateIntervals,
} from '../src/healthIntervalSerializer.js';

const startTime = '2026-10-27T10:00:00.000Z';
const endTime = '2026-10-27T10:05:00.000Z';

const header = [
  '@prefix ex: <http://example.org/health#> .',
  '@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .',
  '',
].join('\n');

test('serializes steps in the existing Health App format', () => {
  const result = serializeHealthIntervals([
    { startTime, endTime, value: 120 },
  ], 'steps');

  const expected = `${header}
<#e0>
  ex:startTime "${startTime}"^^xsd:dateTime ;
  ex:endTime "${endTime}"^^xsd:dateTime ;
  ex:steps "120"^^xsd:float .
`;

  assert.equal(result, expected);
});

test('serializes calories in the existing Health App format', () => {
  const result = serializeHealthIntervals([
    { startTime, endTime, value: 24.5 },
  ], 'calories');

  assert.match(result, /ex:calories "24.5"\^\^xsd:float/);
});

test('serializes heart-rate intervals', () => {
  const result = serializeHeartRateIntervals([
    {
      startTime,
      endTime,
      averageHeartRate: 85,
      maxHeartRate: 110,
      minHeartRate: 70,
    },
  ]);

  const expected = `${header}
<#e0>
  ex:startTime "${startTime}"^^xsd:dateTime ;
  ex:endTime "${endTime}"^^xsd:dateTime ;
  ex:averageHeartRate "85"^^xsd:float ;
  ex:maxHeartRate "110"^^xsd:float ;
  ex:minHeartRate "70"^^xsd:float .
`;

  assert.equal(result, expected);
});

test('rejects invalid intervals', () => {
  assert.throws(() => serializeHealthIntervals([
    {
      startTime: endTime,
      endTime: startTime,
      value: 100,
    },
  ], 'steps'));

  assert.throws(() => serializeHealthIntervals([
    { startTime, endTime, value: -10 },
  ], 'steps'));

  assert.throws(() => serializeHealthIntervals([], 'unknown'));
});

test('supports empty interval arrays', () => {
  assert.equal(
    serializeHealthIntervals([], 'steps'),
    `${header}\n`
  );

  assert.equal(
    serializeHeartRateIntervals([]),
    `${header}\n`
  );
});
