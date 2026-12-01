
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseHealthIntervalsTurtle,
} from '../src/healthIntervalParser.js';

import {
  serializeHealthIntervals,
  serializeHeartRateIntervals,
} from '../src/healthIntervalSerializer.js';

const startTime = '2026-10-27T10:00:00.000Z';
const endTime = '2026-10-27T10:05:00.000Z';

test('parses existing steps Turtle', () => {
  const original = [{ startTime, endTime, value: 120 }];

  const turtle = serializeHealthIntervals(original, 'steps');

  assert.deepEqual(
    parseHealthIntervalsTurtle(turtle, 'steps'),
    [{
      startTime,
      endTime,
      value: 120,
    }]
  );
});

test('parses existing calories Turtle', () => {
  const original = [{ startTime, endTime, value: 24.5 }];

  const turtle = serializeHealthIntervals(original, 'calories');

  assert.deepEqual(
    parseHealthIntervalsTurtle(turtle, 'calories'),
    [{
      startTime,
      endTime,
      value: 24.5,
    }]
  );
});

test('parses existing heart-rate Turtle', () => {
  const original = [{
    startTime,
    endTime,
    averageHeartRate: 85,
    maxHeartRate: 110,
    minHeartRate: 70,
  }];

  const turtle = serializeHeartRateIntervals(original);

  assert.deepEqual(
    parseHealthIntervalsTurtle(turtle, 'heartRate'),
    original
  );
});

test('rejects invalid Turtle without losing existing data', () => {
  assert.throws(
    () => parseHealthIntervalsTurtle(
      'this is not valid Turtle',
      'steps'
    )
  );

  assert.throws(
    () => parseHealthIntervalsTurtle(
      '@prefix ex: <http://example.org/health#> . <#e0> ex:steps "100" .',
      'steps'
    )
  );
});
