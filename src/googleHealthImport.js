import { config } from './config.js';
import {
  serializeHealthIntervals,
  serializeHeartRateIntervals,
} from './healthIntervalSerializer.js';

import {
  parseHealthIntervalsTurtle,
} from './healthIntervalParser.js';


export const GOOGLE_HEALTH_PROVIDER = Object.freeze({
  id: 'personal-google-health',
  name: 'Google - Personal Health Data',
  group: 'personal-health',
  hosts: [
    'health.googleapis.com',
    'oauth2.googleapis.com',
  ],
});

export const GOOGLE_HEALTH_FILES = Object.freeze({
  steps: 'stepsIntervals.ttl',
  calories: 'caloriesIntervals.ttl',
  heartRate: 'heartRateIntervals.ttl',
});


export function googleHealthTarget(ownerWebId, namespace = config.connectionNamespace) {
  const owner = new URL(ownerWebId);
  const marker = owner.pathname.indexOf('/profile/');

  if (
    owner.protocol !== 'https:' ||
    owner.username ||
    owner.password ||
    owner.search ||
    marker < 0
  ) {
    throw new Error('Invalid Google Health owner.');
  }

  const podRoot =
    owner.origin +
    owner.pathname.slice(0, marker) +
    '/';

  if (namespace && !/^[a-z0-9-]{1,32}$/.test(namespace)) throw Error('Invalid Google Health namespace.');
  return new URL(namespace ? `connections/${namespace}/health/` : 'health/', podRoot).href;
}

export function validateGoogleHealthTarget(ownerWebId, targetBase, namespace = config.connectionNamespace) {
  const expectedTarget = googleHealthTarget(ownerWebId, namespace);

  if (targetBase !== expectedTarget) {
    throw new Error(
      'Google Health target must be the owner health directory.'
    );
  }

  return expectedTarget;
}


export function prepareGoogleHealthOperations({
  steps,
  calories,
  heartRate,
}) {
  if (
    !Array.isArray(steps) ||
    !Array.isArray(calories) ||
    !Array.isArray(heartRate)
  ) {
    throw new TypeError(
      'Google Health intervals must be arrays.'
    );
  }

  return [
    {
      op: 'write',
      path: GOOGLE_HEALTH_FILES.steps,
      type: 'text/turtle',
      data: Buffer.from(
        serializeHealthIntervals(steps, 'steps')
      ),
    },
    {
      op: 'write',
      path: GOOGLE_HEALTH_FILES.calories,
      type: 'text/turtle',
      data: Buffer.from(
        serializeHealthIntervals(calories, 'calories')
      ),
    },
    {
      op: 'write',
      path: GOOGLE_HEALTH_FILES.heartRate,
      type: 'text/turtle',
      data: Buffer.from(
        serializeHeartRateIntervals(heartRate)
      ),
    },
  ];
}

export function mergeHealthIntervals(existing, incoming) {
  if (!Array.isArray(existing) || !Array.isArray(incoming)) {
    throw new TypeError('Health intervals must be arrays.');
  }

  const intervals = new Map();

  function add(entry) {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Invalid health interval.');
    }

    const start = Date.parse(entry.startTime);
    const end = Date.parse(entry.endTime);

    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      (end < start || (end === start && !Object.hasOwn(entry, 'averageHeartRate')))
    ) {
      throw new Error('Invalid health interval timestamps.');
    }

    const key = JSON.stringify([
      new Date(start).toISOString(),
      new Date(end).toISOString(),
    ]);

    const previous = intervals.get(key);

    if (previous) {
      if (['value', 'averageHeartRate', 'maxHeartRate', 'minHeartRate'].some(field => previous[field] !== entry[field])) {
        throw new Error(
          'Conflicting health intervals: different values for the same time interval.'
        );
      }

      return;
    }

    intervals.set(key, entry);
  }

  for (const entry of existing) {
    add(entry);
  }

  for (const entry of incoming) {
    add(entry);
  }


  const sorted = [...intervals.values()].sort(
    (a, b) =>
      Date.parse(a.startTime) - Date.parse(b.startTime) ||
      Date.parse(a.endTime) - Date.parse(b.endTime)
  );

  for (let i = 1; i < sorted.length; i++) {
    const previousEnd = Date.parse(sorted[i - 1].endTime);
    const currentStart = Date.parse(sorted[i].startTime);

    if (currentStart < previousEnd) {
      throw new Error('Overlapping health intervals.');
    }
  }

  return sorted;

}

export function mergeGoogleHealthTurtle(existingTurtle, incoming) {
  const metrics = ['steps', 'calories', 'heartRate'];
  const merged = {};

  for (const metric of metrics) {
    const currentTurtle = existingTurtle[metric];

    const existing = currentTurtle === null
      ? []
      : parseHealthIntervalsTurtle(currentTurtle, metric);

    merged[metric] = mergeHealthIntervals(
      existing,
      incoming[metric]
    );
  }

  return {
    steps: serializeHealthIntervals(merged.steps, 'steps'),
    calories: serializeHealthIntervals(merged.calories, 'calories'),
    heartRate: serializeHeartRateIntervals(merged.heartRate),
  };
}
