
const HEADER = [
  '@prefix ex: <http://example.org/health#> .',
  '@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .',
  '',
].join('\n');

function validateInterval(entry, fields) {
  const start = Date.parse(entry?.startTime);
  const end = Date.parse(entry?.endTime);

  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    (end < start || (end === start && !fields.includes('averageHeartRate')))
  ) {
    throw new Error('Invalid health interval timestamps');
  }

  for (const field of fields) {
    if (
      typeof entry[field] !== 'number' ||
      !Number.isFinite(entry[field]) ||
      entry[field] < 0
    ) {
      throw new Error(`Invalid health interval field: ${field}`);
    }
  }
}

export function serializeHealthIntervals(data, metric) {
  if (!['steps', 'calories'].includes(metric)) {
    throw new Error(`Unsupported health metric: ${metric}`);
  }

  if (!Array.isArray(data)) {
    throw new TypeError('Health intervals must be an array');
  }

  const body = data.map((entry, index) => {
    validateInterval(entry, ['value']);

    return [
      `<#e${index}>`,
      `  ex:startTime "${entry.startTime}"^^xsd:dateTime ;`,
      `  ex:endTime "${entry.endTime}"^^xsd:dateTime ;`,
      `  ex:${metric} "${entry.value}"^^xsd:float .`,
    ].join('\n');
  }).join('\n\n');

  return body ? `${HEADER}\n${body}\n` : `${HEADER}\n`;
}

export function serializeHeartRateIntervals(data) {
  if (!Array.isArray(data)) {
    throw new TypeError('Heart-rate intervals must be an array');
  }

  const body = data.map((entry, index) => {
    validateInterval(entry, [
      'averageHeartRate',
      'maxHeartRate',
      'minHeartRate',
    ]);

    return [
      `<#e${index}>`,
      `  ex:startTime "${entry.startTime}"^^xsd:dateTime ;`,
      `  ex:endTime "${entry.endTime}"^^xsd:dateTime ;`,
      `  ex:averageHeartRate "${entry.averageHeartRate}"^^xsd:float ;`,
      `  ex:maxHeartRate "${entry.maxHeartRate}"^^xsd:float ;`,
      `  ex:minHeartRate "${entry.minHeartRate}"^^xsd:float .`,
    ].join('\n');
  }).join('\n\n');

  return body ? `${HEADER}\n${body}\n` : `${HEADER}\n`;
}
