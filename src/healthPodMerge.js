import { mergeHealthIntervals } from './googleHealthImport.js';
import { parseHealthIntervalsTurtle } from './healthIntervalParser.js';
import {
  serializeHealthIntervals,
  serializeHeartRateIntervals,
} from './healthIntervalSerializer.js';

const METRIC_FILES = Object.freeze({
  steps: 'stepsIntervals.ttl',
  calories: 'caloriesIntervals.ttl',
  heartRate: 'heartRateIntervals.ttl',
});

// Pure, side-effect-free transformation. The storage layer re-runs this
// operation after every ETag conflict, against the latest fetched version.
export function mergeHealthTurtleResource(existingTurtle, operation) {
  if (!operation || operation.op !== 'merge-health-turtle') {
    throw new Error('Invalid health merge operation.');
  }
  const { metric, path, intervals } = operation;
  if (!Object.hasOwn(METRIC_FILES, metric) || path !== METRIC_FILES[metric]) {
    throw new Error('Invalid health resource path.');
  }
  if (operation.type !== 'text/turtle' || !Array.isArray(intervals)) {
    throw new Error('Invalid health merge payload.');
  }
  if (existingTurtle !== null && typeof existingTurtle !== 'string') {
    throw new Error('Invalid existing health Turtle.');
  }
  const existing = existingTurtle === null
    ? []
    : parseHealthIntervalsTurtle(existingTurtle, metric);
  const merged = mergeHealthIntervals(existing, intervals);
  const turtle = metric === 'heartRate'
    ? serializeHeartRateIntervals(merged)
    : serializeHealthIntervals(merged, metric);
  return Buffer.from(turtle, 'utf8');
}
