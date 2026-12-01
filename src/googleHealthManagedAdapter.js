// Merge observations into the three files explicitly shared with the worker.
import { prepareGoogleHealthSync } from './googleHealthSyncPlan.js';
import { validateGoogleHealthTarget, GOOGLE_HEALTH_FILES } from './googleHealthImport.js';
import { writeImportResource } from './importStorage.js';

const FIVE_MINUTES = 300_000;
const ONE_DAY = 86_400_000;
const ALLOWED = Object.freeze({
  steps: GOOGLE_HEALTH_FILES.steps,
  calories: GOOGLE_HEALTH_FILES.calories,
  heartRate: GOOGLE_HEALTH_FILES.heartRate,
});

export function googleHealthSyncWindow(now = Date.now()) {
  if (!Number.isFinite(now)) throw Error('Invalid Google Health sync time.');
  const end = Math.floor(now / FIVE_MINUTES) * FIVE_MINUTES;
  return {
    startTime: new Date(end - ONE_DAY).toISOString(),
    endTime: new Date(end).toISOString(),
  };
}

export async function runGoogleHealthManagedImport(row, {
  podFetch, authorizationStore, clientSecret, backupDir, signal,
  fetcher = fetch, now = Date.now(),
  prepare = prepareGoogleHealthSync,
  write = writeImportResource,
} = {}) {
  if (!row || row.provider !== 'personal-google-health' ||
      typeof row.ownerWebId !== 'string' || typeof row.targetBase !== 'string') {
    throw Error('Invalid Google Health import.');
  }
  validateGoogleHealthTarget(row.ownerWebId, row.targetBase);
  if (typeof podFetch !== 'function' || !authorizationStore ||
      typeof authorizationStore.accessToken !== 'function' ||
      typeof clientSecret !== 'string' || !clientSecret ||
      typeof backupDir !== 'string' || !backupDir) {
    throw Error('Google Health import dependencies are missing.');
  }
  if (signal?.aborted) throw Error('Google Health sync cancelled.');
  const operations = await prepare({
    ownerWebId: row.ownerWebId, authorizationStore, clientSecret,
    ...googleHealthSyncWindow(now), fetcher, signal,
  });
  if (!Array.isArray(operations) || operations.length > 3) {
    throw Error('Invalid Google Health sync operations.');
  }
  const used = new Set();
  // Validate the whole plan before any Pod mutation.
  for (const op of operations) {
    if (!op || op.op !== 'merge-health-turtle' ||
        !Object.hasOwn(ALLOWED, op.metric) ||
        op.path !== ALLOWED[op.metric] || op.type !== 'text/turtle' ||
        !Array.isArray(op.intervals) || op.intervals.length === 0 ||
        used.has(op.metric)) {
      throw Error('Invalid Google Health sync operations.');
    }
    used.add(op.metric);
  }
  if (!operations.length) return { files: 0, changed: 0, added: 0, resources: [] };
  const resources = [];
  for (const op of operations) {
    if (signal?.aborted) throw Error('Google Health sync cancelled.');
    if (authorizationStore.read && !authorizationStore.read(row.ownerWebId)) throw Error('Google Health authorization was withdrawn.');
    resources.push(await write(podFetch, row.targetBase, op, backupDir, signal));
  }
  return {
    files: resources.length,
    changed: resources.filter(r => r.changed).length,
    added: resources.reduce((n, r) => n + (r.added || 0), 0),
    resources,
  };
}
