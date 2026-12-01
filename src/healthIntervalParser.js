
import { Parser } from 'n3';

const HEALTH_NS = 'http://example.org/health#';
const XSD_NS = 'http://www.w3.org/2001/XMLSchema#';

export function parseHealthIntervalsTurtle(turtle, metric) {
  const fields = {
    steps: ['steps'],
    calories: ['calories'],
    heartRate: [
      'averageHeartRate',
      'maxHeartRate',
      'minHeartRate',
    ],
  };

  if (!Object.hasOwn(fields, metric)) {
    throw new Error('Unsupported health metric.');
  }

  if (typeof turtle !== 'string') {
    throw new TypeError('Health Turtle must be a string.');
  }

  const parser = new Parser({
    baseIRI: 'https://example.org/health/intervals.ttl',
  });

  const quads = parser.parse(turtle);
  const entries = new Map();
  const allowed = new Set([
    'startTime',
    'endTime',
    ...fields[metric],
  ]);

  for (const quad of quads) {
    if (
      quad.subject.termType !== 'NamedNode' ||
      quad.predicate.termType !== 'NamedNode' ||
      !quad.predicate.value.startsWith(HEALTH_NS) ||
      quad.object.termType !== 'Literal'
    ) {
      throw new Error('Invalid health Turtle structure.');
    }

    const field = quad.predicate.value.slice(HEALTH_NS.length);

    if (!allowed.has(field)) {
      throw new Error('Unexpected health interval field.');
    }

    const id = quad.subject.value;
    const entry = entries.get(id) ?? {};

    if (Object.hasOwn(entry, field)) {
      throw new Error('Duplicate health interval field.');
    }

    const datatype = quad.object.datatype.value;

    if (field === 'startTime' || field === 'endTime') {
      if (datatype !== XSD_NS + 'dateTime') {
        throw new Error('Invalid health timestamp datatype.');
      }

      entry[field] = quad.object.value;
    } else {
      if (!['float','double','decimal','integer'].some(kind => datatype === XSD_NS + kind)) {
        throw new Error('Invalid health value datatype.');
      }

      const value = Number(quad.object.value);

      if (!Number.isFinite(value) || value < 0) {
        throw new Error('Invalid health interval value.');
      }

      entry[metric === 'heartRate' ? field : 'value'] = value;
    }

    entries.set(id, entry);
  }

  const result = [...entries.values()];

  for (const entry of result) {
    const start = Date.parse(entry.startTime);
    const end = Date.parse(entry.endTime);

    if (
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      (end < start || (end === start && metric !== 'heartRate')) ||
      !(metric === 'heartRate'
        ? fields[metric].every(field => Object.hasOwn(entry, field))
        : Object.hasOwn(entry, 'value'))
    ) {
      throw new Error('Incomplete or invalid health interval.');
    }
  }

  return result.sort(
    (a, b) =>
      Date.parse(a.startTime) - Date.parse(b.startTime)
  );
}
