import { createHash } from 'node:crypto';
export const OBSERVATION_ERRORS = [
  'Invalid observation settings.', 'Observation timestamp is invalid or ambiguous.',
  'Observation identifier is missing.', 'Observation response must be an array of records.',
  'Observation history has a different configuration. Use a separate target.',
  'Observation history is invalid; existing data was left unchanged.',
  'Observation history changed concurrently; retry the import.',
  'Time placeholders are only allowed in URL paths and query parameters.',
  'Incremental retrieval requires a {from} placeholder.',
];
export function pointer(value, path) {
  for (const key of path.slice(1).split('/').map(v => v.replace(/~1/g, '/').replace(/~0/g, '~'))) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}
const validPointer = s => typeof s === 'string' && s.startsWith('/') && s.length <= 300 && !/~(?![01])/u.test(s);
export function observationOptions(options = {}) {
  const timestampPath = options.recordTimestampPath || '/timestamp';
  const keyPaths = Array.isArray(options.recordKeyPaths) ? options.recordKeyPaths : String(options.recordKeyPaths || '').split(/[\n,]/).map(s => s.trim()).filter(Boolean);
  const timeZone = options.recordTimeZone || 'UTC';
  const incremental = options.incremental === true;
  const initialLookbackHours = options.initialLookbackHours ?? 24, windowHours = options.windowHours ?? 6, overlapMinutes = options.overlapMinutes ?? 30;
  if (options.incremental !== undefined && typeof options.incremental !== 'boolean') throw Error(OBSERVATION_ERRORS[0]);
  if (!validPointer(timestampPath) || keyPaths.length > 8 || keyPaths.some(p => !validPointer(p)) || typeof timeZone !== 'string' || timeZone.length > 80 ||
    !Number.isFinite(initialLookbackHours) || initialLookbackHours < 1 || initialLookbackHours > 87600 ||
    !Number.isFinite(windowHours) || windowHours < 1 || windowHours > 168 ||
    !Number.isInteger(overlapMinutes) || overlapMinutes < 0 || overlapMinutes > 1440) throw Error(OBSERVATION_ERRORS[0]);
  try { new Intl.DateTimeFormat('en', { timeZone }).format(); } catch { throw Error(OBSERVATION_ERRORS[0]); }
  return { timestampPath, keyPaths, timeZone, incremental, initialLookbackHours, windowHours, overlapMinutes };
}
const partsAt = (ms, zone) => Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(ms)).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
export function observationTime(value, zone = 'UTC') {
  if (typeof value !== 'string') throw Error(OBSERVATION_ERRORS[1]);
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!m) throw Error(OBSERVATION_ERRORS[1]);
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(v => Number(v || 0));
  const ms = Math.round(Number(m[7] || 0) * 1000), base = Date.UTC(year, month - 1, day, hour, minute, second, ms), d = new Date(base);
  if (year < 1970 || month < 1 || month > 12 || day < 1 || d.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) throw Error(OBSERVATION_ERRORS[1]);
  if (m[8]) { const stamp = Date.parse(value); if (!Number.isFinite(stamp)) throw Error(OBSERVATION_ERRORS[1]); return new Date(stamp).toISOString(); }
  const offsets = new Set();
  for (const delta of [-36, -12, 0, 12, 36]) {
    const instant = base + delta * 3600000, p = partsAt(instant, zone);
    offsets.add(Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - (instant - ms));
  }
  const candidates = [...offsets].map(offset => base - offset).filter(instant => {
    const p = partsAt(instant, zone); return p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute && p.second === second;
  });
  if (candidates.length !== 1) throw Error(OBSERVATION_ERRORS[1]);
  return new Date(candidates[0]).toISOString();
}
export const schemaSignature = options => createHash('sha256').update(JSON.stringify([options.timestampPath, options.keyPaths, options.timeZone])).digest('hex');
export function recordIdentity(record, options) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) throw Error(OBSERVATION_ERRORS[3]);
  const timestamp = observationTime(pointer(record, options.timestampPath), options.timeZone);
  const values = options.keyPaths.map(path => pointer(record, path));
  if (values.some(v => !['string', 'number', 'boolean'].includes(typeof v) || v === '' || typeof v === 'number' && !Number.isFinite(v))) throw Error(OBSERVATION_ERRORS[2]);
  return { timestamp, key: JSON.stringify([timestamp, ...values]) };
}
export function mergeObservations(previous, incoming, options) {
  if (!Array.isArray(previous) || !Array.isArray(incoming) || incoming.length > 50000) throw Error(OBSERVATION_ERRORS[3]);
  const seen = new Set(previous.map(record => recordIdentity(record, options).key)), rows = previous.slice(); let added = 0;
  const ordered = incoming.map(record => ({ record, ...recordIdentity(record, options) })).sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  for (const { record, key } of ordered) if (!seen.has(key)) { rows.push(record); seen.add(key); added++; }
  return { rows, added, duplicates: incoming.length - added };
}
export function observationWindow(state, options, now = new Date()) {
  const end = new Date(now).getTime();
  if (!Number.isFinite(end)) throw Error(OBSERVATION_ERRORS[0]);
  const initial = state?.startedFrom || new Date(end - options.initialLookbackHours * 3600000).toISOString();
  const cursor = state?.coveredUntil || initial;
  if (!Number.isFinite(Date.parse(cursor)) || !Number.isFinite(Date.parse(initial))) throw Error(OBSERVATION_ERRORS[5]);
  if (Date.parse(cursor) > end) throw Error(OBSERVATION_ERRORS[5]);
  const to = Math.min(end, Date.parse(cursor) + options.windowHours * 3600000);
  const from = Math.max(Date.parse(initial), Date.parse(cursor) - options.overlapMinutes * 60000);
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), now: new Date(end).toISOString(), startedFrom: initial };
}
export function resolveTimeUrl(endpoint, window) {
  const original = new URL(endpoint);
  if (/[{}]|%7[bd]/i.test(original.origin) || original.username || original.password) throw Error(OBSERVATION_ERRORS[7]);
  const plain = endpoint.replace(/%7B/ig, '{').replace(/%7D/ig, '}');
  if (!plain.includes('{from}')) throw Error(OBSERVATION_ERRORS[8]);
  const expanded = plain.replace(/\{(from|to|now)\}/g, (_, key) => encodeURIComponent(new Date(window[key]).toISOString().replace(/\.\d{3}Z$/, 'Z')));
  if (/[{}]/.test(expanded) || new URL(expanded).origin !== original.origin) throw Error(OBSERVATION_ERRORS[7]);
  return expanded;
}
export function recordsInWindow(records, options, window) {
  if (!Array.isArray(records)) throw Error(OBSERVATION_ERRORS[3]);
  return records.filter(record => { const { timestamp } = recordIdentity(record, options); return !window || timestamp >= window.from && timestamp <= window.to; });
}
