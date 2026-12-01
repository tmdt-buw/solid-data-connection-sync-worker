
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseHealthIntervalsTurtle,
} from '../src/healthIntervalParser.js';

import {
  serializeHealthIntervals,
} from '../src/healthIntervalSerializer.js';

import {
  GOOGLE_HEALTH_PROVIDER,
  GOOGLE_HEALTH_FILES,
  validateGoogleHealthTarget,
  prepareGoogleHealthOperations,
  mergeHealthIntervals,
  mergeGoogleHealthTurtle,
} from '../src/googleHealthImport.js';

import {
  PROVIDERS,
} from '../src/importRunner.js';

import {
  importTemplates,
} from '../src/importTemplates.js';

test('Google Health has its own provider identity', () => {
  assert.equal(
    GOOGLE_HEALTH_PROVIDER.id,
    'personal-google-health'
  );

  assert.equal(
    GOOGLE_HEALTH_PROVIDER.group,
    'personal-health'
  );

  assert.ok(
    GOOGLE_HEALTH_PROVIDER.hosts.includes(
      'health.googleapis.com'
    )
  );
});

test('uses the existing Solid Health interval filenames', () => {
  assert.deepEqual(GOOGLE_HEALTH_FILES, {
    steps: 'stepsIntervals.ttl',
    calories: 'caloriesIntervals.ttl',
    heartRate: 'heartRateIntervals.ttl',
  });
});

test('merges intervals in chronological order without duplicates', () => {
  const earlier = {
    startTime: '2026-10-20T10:00:00.000Z',
    endTime: '2026-10-20T10:05:00.000Z',
    value: 100,
  };

  const later = {
    startTime: '2026-10-28T10:00:00.000Z',
    endTime: '2026-10-28T10:05:00.000Z',
    value: 150,
  };

  const result = mergeHealthIntervals(
    [later],
    [earlier, later, earlier]
  );

  assert.deepEqual(result, [earlier, later]);
});

test('rejects conflicting and invalid health intervals', () => {
  const original = {
    startTime: '2026-10-20T10:00:00.000Z',
    endTime: '2026-10-20T10:05:00.000Z',
    value: 100,
  };

  assert.throws(
    () => mergeHealthIntervals(
      [original],
      [{ ...original, value: 200 }]
    ),
    /Conflicting health intervals/
  );

  assert.throws(
    () => mergeHealthIntervals(
      [],
      [{
        startTime: 'invalid-date',
        endTime: original.endTime,
        value: 100,
      }]
    ),
    /Invalid health interval timestamps/
  );

  assert.throws(
    () => mergeHealthIntervals(
      [],
      [{
        startTime: original.endTime,
        endTime: original.startTime,
        value: 100,
      }]
    ),
    /Invalid health interval timestamps/
  );
});

test('unfinished provider is not registered for execution', () => {
  assert.equal(
    Object.hasOwn(PROVIDERS, GOOGLE_HEALTH_PROVIDER.id),
    false
  );

  assert.equal(
    importTemplates().some(
      template => template.id === GOOGLE_HEALTH_PROVIDER.id
    ),
    false
  );
});


test('Google Health target is restricted to the owner health directory', () => {
  const ownerWebId =
    'https://pod.example/alice/profile/card#me';

  const expected =
    'https://pod.example/alice/health/';

  assert.equal(
    validateGoogleHealthTarget(ownerWebId, expected),
    expected
  );

  const invalidTargets = [
    'https://pod.example/alice/health-backup/',
    'https://pod.example/bob/health/',
    'https://other.example/alice/health/',
    'https://pod.example/alice/connections/test/',
    'https://pod.example/alice/health/../private/',
  ];

  for (const target of invalidTargets) {
    assert.throws(
      () => validateGoogleHealthTarget(ownerWebId, target),
      /Google Health target must be/
    );
  }
});

test('prepares three compatible Turtle write operations', () => {
  const startTime = '2026-10-27T10:00:00.000Z';
  const endTime = '2026-10-27T10:05:00.000Z';

  const operations = prepareGoogleHealthOperations({
    steps: [{ startTime, endTime, value: 120 }],
    calories: [{ startTime, endTime, value: 24.5 }],
    heartRate: [{
      startTime,
      endTime,
      averageHeartRate: 85,
      maxHeartRate: 110,
      minHeartRate: 70,
    }],
  });

  assert.equal(operations.length, 3);

  assert.deepEqual(
    operations.map(op => op.path),
    [
      'stepsIntervals.ttl',
      'caloriesIntervals.ttl',
      'heartRateIntervals.ttl',
    ]
  );

  for (const operation of operations) {
    assert.equal(operation.op, 'write');
    assert.equal(operation.type, 'text/turtle');
    assert.ok(Buffer.isBuffer(operation.data));
  }

  assert.match(
    operations[0].data.toString(),
    /ex:steps "120"\^\^xsd:float/
  );

  assert.match(
    operations[1].data.toString(),
    /ex:calories "24.5"\^\^xsd:float/
  );

  assert.match(
    operations[2].data.toString(),
    /ex:averageHeartRate "85"\^\^xsd:float/
  );
});

test('merges new intervals without losing historical data', () => {
  const oldInterval = {
    startTime: '2026-10-20T10:00:00.000Z',
    endTime: '2026-10-20T10:05:00.000Z',
    value: 100,
  };

  const newInterval = {
    startTime: '2026-10-28T10:00:00.000Z',
    endTime: '2026-10-28T10:05:00.000Z',
    value: 150,
  };

  const result = mergeHealthIntervals(
    [oldInterval],
    [oldInterval, newInterval]
  );

  assert.deepEqual(result, [
    oldInterval,
    newInterval,
  ]);
});

test('Turtle round-trip preserves historical steps', () => {
  const oldInterval = {
    startTime: '2026-10-20T10:00:00.000Z',
    endTime: '2026-10-20T10:05:00.000Z',
    value: 100,
  };

  const newInterval = {
    startTime: '2026-10-28T10:00:00.000Z',
    endTime: '2026-10-28T10:05:00.000Z',
    value: 150,
  };

  // Simulate the existing Turtle file in the Solid Pod.
  const existingTurtle = serializeHealthIntervals(
    [oldInterval],
    'steps'
  );

  // Read the existing data.
  const existing = parseHealthIntervalsTurtle(
    existingTurtle,
    'steps'
  );

  // Merge the existing data with the new Google data.
  const merged = mergeHealthIntervals(
    existing,
    [oldInterval, newInterval]
  );

  // Create the updated Turtle file.
  const updatedTurtle = serializeHealthIntervals(
    merged,
    'steps'
  );

  // Read the updated Turtle again to verify its contents.
  const result = parseHealthIntervalsTurtle(
    updatedTurtle,
    'steps'
  );

  assert.deepEqual(result, [
    oldInterval,
    newInterval,
  ]);
});


test('rejects overlapping health intervals', () => {
  const existing = {
    startTime: '2026-10-28T10:00:00.000Z',
    endTime: '2026-10-28T10:05:00.000Z',
    value: 100,
  };

  const overlapping = {
    startTime: '2026-10-28T10:03:00.000Z',
    endTime: '2026-10-28T10:08:00.000Z',
    value: 150,
  };

  assert.throws(
    () => mergeHealthIntervals(
      [existing],
      [overlapping]
    ),
    /Overlapping health intervals/
  );
});


test('merges Turtle data for all three health metrics', () => {
  const startTime = '2026-10-20T10:00:00.000Z';
  const endTime = '2026-10-20T10:05:00.000Z';

  const newStart = '2026-10-28T10:00:00.000Z';
  const newEnd = '2026-10-28T10:05:00.000Z';

  const existingSteps = [
    { startTime, endTime, value: 100 },
  ];

  const incomingSteps = [
    { startTime: newStart, endTime: newEnd, value: 150 },
  ];

  const result = mergeGoogleHealthTurtle(
    {
      steps: serializeHealthIntervals(existingSteps, 'steps'),
      calories: null,
      heartRate: null,
    },
    {
      steps: incomingSteps,
      calories: [
        { startTime: newStart, endTime: newEnd, value: 25 },
      ],
      heartRate: [{
        startTime: newStart,
        endTime: newEnd,
        averageHeartRate: 85,
        maxHeartRate: 110,
        minHeartRate: 70,
      }],
    }
  );

  assert.deepEqual(
    parseHealthIntervalsTurtle(result.steps, 'steps'),
    [...existingSteps, ...incomingSteps]
  );

  assert.deepEqual(
    parseHealthIntervalsTurtle(result.calories, 'calories'),
    [{ startTime: newStart, endTime: newEnd, value: 25 }]
  );

  assert.deepEqual(
    parseHealthIntervalsTurtle(result.heartRate, 'heartRate'),
    [{
      startTime: newStart,
      endTime: newEnd,
      averageHeartRate: 85,
      maxHeartRate: 110,
      minHeartRate: 70,
    }]
  );
});
