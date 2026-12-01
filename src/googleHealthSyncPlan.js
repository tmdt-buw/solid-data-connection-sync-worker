// Prepare a complete change set before writing any Google Health measurements.
// The caller supplies the server-side token store. No token is returned in a plan.
import { readGoogleHealthRollups } from './googleHealthApi.js';
import { normalizeGoogleHealthRollups } from './googleHealthNormalizer.js';
import { GOOGLE_HEALTH_FILES } from './googleHealthImport.js';

const METRICS = Object.freeze(['steps', 'calories', 'heartRate']);
const FIVE_MINUTES = 300_000;
const MAX_WINDOW = 7 * 24 * 60 * 60 * 1000;

function validateWindow(startTime, endTime) {
  if (typeof startTime !== 'string' || typeof endTime !== 'string' ||
      !/^\d{4}-\d\d-\d\dT/.test(startTime) || !/^\d{4}-\d\d-\d\dT/.test(endTime) ||
      !/(?:Z|[+-]\d\d:\d\d)$/.test(startTime) || !/(?:Z|[+-]\d\d:\d\d)$/.test(endTime)) {
    throw Error('Invalid Google Health sync window.');
  }
  const start = Date.parse(startTime);
  const end = Date.parse(endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start ||
      end - start > MAX_WINDOW || start % FIVE_MINUTES !== 0 || end % FIVE_MINUTES !== 0) {
    throw Error('Invalid Google Health sync window.');
  }
  return { startTime: new Date(start).toISOString(), endTime: new Date(end).toISOString() };
}

export async function prepareGoogleHealthSync({
  ownerWebId, authorizationStore, clientSecret, startTime, endTime,
  fetcher = fetch, signal,
}) {
  const window = validateWindow(startTime, endTime);
  if (typeof ownerWebId !== 'string' || !ownerWebId.startsWith('https://') ||
      !authorizationStore || typeof authorizationStore.accessToken !== 'function') {
    throw Error('Invalid Google Health sync authorization.');
  }
  if (signal?.aborted) throw Error('Google Health sync cancelled.');
  // accessToken() is server-only; never put credentials in operations or logs.
  const accessToken = await authorizationStore.accessToken({
    ownerWebId, clientSecret, fetcher,
  });
  const operations = [];
  for (const metric of METRICS) {
    if (signal?.aborted) throw Error('Google Health sync cancelled.');
    const points = await readGoogleHealthRollups({
      metric, accessToken, ...window, fetcher, signal,
    });
    const intervals = normalizeGoogleHealthRollups(metric, points, window);
    // Do not write an empty snapshot. A missing metric must not erase history.
    if (intervals.length === 0) continue;
    operations.push({
      op: 'merge-health-turtle', metric,
      path: GOOGLE_HEALTH_FILES[metric], type: 'text/turtle', intervals,
    });
  }
  return operations;
}
