import { boundedRead, hash, writeImportResource } from './importStorage.js';
import { schemaSignature, recordIdentity, mergeObservations, OBSERVATION_ERRORS } from './observationCore.js';
export async function readObservationDocument(fetcher, url) {
  const response = await fetcher(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (response.status === 404) return { value: null, raw: null };
  if (!response.ok) throw Error('Pod read returned HTTP ' + response.status + '.');
  const raw = await boundedRead(response, 32 * 1024 * 1024);
  try { return { value: JSON.parse(raw), raw }; } catch { throw Error(OBSERVATION_ERRORS[5]); }
}
export async function observationState(fetcher, indexUrl, options) {
  const saved = await readObservationDocument(fetcher, indexUrl);
  if (saved.raw !== null && (!saved.value || typeof saved.value !== 'object' || saved.value.profile !== 'Observation history' || !Array.isArray(saved.value.days) || saved.value.days.some(d => !d || typeof d !== 'object' || !/^\d{4}-\d{2}-\d{2}$/.test(d.date) || !Number.isInteger(d.records) || d.records < 0))) throw Error(OBSERVATION_ERRORS[5]);
  if (saved.value && saved.value.signature !== schemaSignature(options)) throw Error(OBSERVATION_ERRORS[4]);
  return saved;
}
export async function planObservationWrites(fetcher, indexUrl, records, options, { window = null, checkpoint = true, metadata = {}, compression = 'json' } = {}) {
  const saved = await observationState(fetcher, indexUrl, options), base = new URL('.', indexUrl).href, name = indexUrl.slice(base.length);
  if (!/^[a-zA-Z0-9_.-]+$/.test(name)) throw Error('Invalid import target.');
  if (!Array.isArray(records) || records.length > 50000) throw Error(OBSERVATION_ERRORS[3]);
  const groups = new Map();
  for (const record of records) {
    const day = recordIdentity(record, options).timestamp.slice(0, 10);
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day).push(record);
  }
  const days = new Map((saved.value?.days || []).map(d => [d.date, d])), operations = [];
  if (saved.value?.historyCompression === 'gzip' && compression !== 'gzip') throw Error('Gzip history cannot be disabled while existing readers use it.');
  // Migrate/repair every indexed day, even if the source has no new readings.
  if (compression === 'gzip') for (const [day, entry] of days) {
    if (entry.file !== name + '.day-' + day + '.json') throw Error(OBSERVATION_ERRORS[5]);
    if (!groups.has(day)) groups.set(day, []);
  }
  for (const [day, incoming] of groups) {
    const path = name + '.day-' + day + '.json', prior = await readObservationDocument(fetcher, base + path);
    const merged = mergeObservations(prior.raw === null ? [] : prior.value, incoming, options);
    if (days.has(day) && prior.raw === null) throw Error(OBSERVATION_ERRORS[5]);
    days.set(day, { date: day, file: path, records: merged.rows.length, ...(compression === 'gzip' ? { compressedFile: path + '.gz', compression: 'gzip' } : {}) });
    if (merged.added || compression === 'gzip') operations.push({ op: 'write', path, type: 'application/json', mode: 'append', data: merged.added || !prior.raw ? Buffer.from(JSON.stringify(merged.rows, null, 2)) : prior.raw, expectedHash: prior.raw ? hash(prior.raw) : null, addedRecords: merged.added, ...(compression === 'gzip' ? { compression: 'gzip' } : {}) });
  }
  const state = { ...saved.value, ...metadata, profile: 'Observation history', signature: schemaSignature(options), timestampPath: options.timestampPath, keyPaths: options.keyPaths, timeZone: options.timeZone, days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)) };
  if (compression === 'gzip') state.historyCompression = 'gzip';
  if (window) {
    state.startedFrom = saved.value?.startedFrom || window.startedFrom;
    state.coveredUntil = checkpoint ? window.to : saved.value?.coveredUntil || null;
  }
  if (operations.length || !saved.value || state.coveredUntil !== saved.value.coveredUntil) state.updated_at = new Date().toISOString();
  const body = Buffer.from(JSON.stringify(state, null, 2));
  if (!saved.raw?.equals(body)) operations.push({ op: 'write', path: name, type: 'application/json', data: body, expectedHash: saved.raw ? hash(saved.raw) : null });
  return { base, operations, state, added: operations.reduce((sum, op) => sum + (op.addedRecords || 0), 0), duplicates: records.length - operations.reduce((sum, op) => sum + (op.addedRecords || 0), 0) };
}
export async function commitObservationPlan(fetcher, plan, backupDir, signal) {
  const resources = [];
  for (const op of plan.operations) {
    if (signal?.aborted) throw Error('Import stopped.');
    resources.push(await writeImportResource(fetcher, plan.base, op, backupDir, signal));
  }
  return { ...plan, resources };
}
