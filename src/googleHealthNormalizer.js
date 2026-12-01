// Normalize the reconciled five-minute buckets from Google Health v4.
function instant(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) throw new Error('Invalid Google Health timestamp.');
  const n = Date.parse(value);
  if (!Number.isFinite(n)) throw new Error('Invalid Google Health timestamp.');
  return n;
}
function numeric(value, kind) {
  if ((typeof value !== 'number' && typeof value !== 'string') || value === '' || !Number.isFinite(Number(value)) || Number(value) < 0) throw new Error(`Invalid Google Health ${kind}.`);
  return Number(value);
}
function addUnique(map, entry) {
  const key = entry.startTime + '/' + entry.endTime;
  const old = map.get(key);
  if (old && JSON.stringify(old) !== JSON.stringify(entry)) throw new Error('Conflicting Google Health data points.');
  map.set(key, entry);
}

export function normalizeGoogleHealthRollups(metric, points, window) {
  const withinStart = instant(window.startTime), withinEnd = instant(window.endTime);
  const field = { steps: 'steps', calories: 'totalCalories', heartRate: 'heartRate' }[metric];
  if (!field || !Array.isArray(points)) throw Error('Unsupported Google Health metric.');
  const intervals = new Map();
  for (const point of points) {
    const start = instant(point?.startTime), end = instant(point?.endTime);
    if (start < withinStart || end > withinEnd || start % 300000 || end - start !== 300000) throw Error('Invalid Google Health rollup interval.');
    const value = point[field];
    // A window without observations contains no measurement.
    if (!value && Object.keys(point).every(key => ['startTime','endTime'].includes(key))) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid Google Health metric response.');
    const times = { startTime: new Date(start).toISOString(), endTime: new Date(end).toISOString() };
    if (!Object.keys(value).length) continue;
    if (metric === 'heartRate') {
      const average = numeric(value.beatsPerMinuteAvg, metric), min = numeric(value.beatsPerMinuteMin, metric), max = numeric(value.beatsPerMinuteMax, metric);
      if (min <= 0 || min > average || average > max || max > 300) throw Error('Invalid Google Health heart-rate range.');
      addUnique(intervals, { ...times, averageHeartRate: average, maxHeartRate: max, minHeartRate: min });
    } else {
      const n = numeric(metric === 'steps' ? value.countSum : value.kcalSum, metric);
      if (metric === 'steps' && !Number.isSafeInteger(n)) throw Error('Invalid Google Health step count.');
      addUnique(intervals, { ...times, value: n });
    }
  }
  return [...intervals.values()].sort((a, b) => a.startTime.localeCompare(b.startTime));
}
