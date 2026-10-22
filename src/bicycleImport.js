import { setTimeout as delay } from 'node:timers/promises';
import { connectionFetch } from './connectionFetch.js';
import { boundedRead, hash, mergeHistory, targetUrl } from './importStorage.js';

export const BICYCLE_STATE_FILE = 'bicycle-sync-state.json';
const HOUR = 3600000;
const iso = value => new Date(value).toISOString();
const time = value => typeof value === 'string' ? Date.parse(value) : NaN;
const invalid = () => Error('Invalid bicycle import response or checkpoint. Existing data was retained.');

export function bicycleFilename({ name, id }) {
  const replacements = { 'ä': 'ae', 'ö': 'oe', 'ü': 'ue', 'Ä': 'Ae', 'Ö': 'Oe', 'Ü': 'Ue', 'ß': 'ss', ' ': '_', ':': '', '/': '_' };
  for (const [before, after] of Object.entries(replacements)) name = name.replaceAll(before, after);
  return `bicycle_${name.replace(/[^\p{L}\p{N}_.-]/gu, '')}_${id}.json`;
}

async function readSaved(fetcher, url, signal) {
  const response = await fetcher(url, { redirect: 'error', headers: { Accept: 'application/json' }, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000) });
  if (response.status === 404) return { raw: null, value: null };
  if (!response.ok) throw Error(`Pod read returned HTTP ${response.status}.`);
  const raw = await boundedRead(response);
  try { return { raw, value: JSON.parse(raw) }; } catch { throw invalid(); }
}

function validateCheckpoint(state, file, now) {
  if (!state || state.file !== file || !['historyStart', 'backfillBefore', 'liveUntil'].every(key => Number.isFinite(time(state[key])) && time(state[key]) <= now) || time(state.historyStart) > time(state.backfillBefore) || time(state.backfillBefore) > time(state.liveUntil)) throw invalid();
  for (const lane of ['livePage', 'historyPage']) {
    const page = state[lane];
    if (page === undefined || page === null) continue;
    if (!Number.isFinite(time(page.from)) || !Number.isFinite(time(page.to)) || time(page.from) < time(state.historyStart) || time(page.from) >= time(page.to) || time(page.to) > now || typeof page.cursor !== 'string' || !/^[a-f0-9-]{1,128}$/i.test(page.cursor)) throw invalid();
    if (lane === 'historyPage' && page.to !== state.backfillBefore) throw invalid();
    if (lane === 'livePage' && time(page.to) < time(state.liveUntil)) throw invalid();
  }
}

/** Read-only plan: consume bounded API pages, then commit data before checkpoints. */
export async function prepareBicycle({ source, sourceSecret, podFetch, targetBase, fetcher = connectionFetch, signal, now = new Date(), pageDelayMs = 250 }) {
  if (!sourceSecret) throw Error('Provider credential is missing.');
  const nowMs = new Date(now).getTime();
  if (!Number.isFinite(nowMs) || !podFetch || !targetBase) throw invalid();
  const saved = await readSaved(podFetch, targetUrl(targetBase, BICYCLE_STATE_FILE), signal);
  if (saved.raw && (saved.value?.version !== 1 || !saved.value.counters || typeof saved.value.counters !== 'object' || Array.isArray(saved.value.counters))) throw invalid();
  const state = saved.value ? structuredClone(saved.value) : { version: 1, counters: {} };
  const windowMs = source.windowHours * HOUR, overlapMs = source.overlapMinutes * 60000;
  const pageBudget = Math.max(1, Math.floor(96 / (source.devices.length * 2)));
  let requests = 0, bytes = 0, added = 0;
  const operations = [], progress = [];

  async function readWindow(device, window) {
    const rows = [], cursors = new Set(window.cursor ? [window.cursor] : []), identities = new Set();
    let cursor = window.cursor;
    for (let page = 0; page < pageBudget; page++) {
      if (signal?.aborted) throw Error('Import stopped.');
      const url = new URL(`https://element-iot.com/api/v1/devices/${device.id}/readings`);
      // ELEMENT pagination and time bounds: manufacturer handbook, section 19.4.
      // after is exclusive. Include the exact window start, also for sub-ms readings.
      for (const [key, value] of Object.entries({ limit: '100', sort: 'measured_at', sort_direction: 'asc', after: iso(time(window.from) - 1), before: window.to, auth: sourceSecret, ...(cursor ? { retrieve_after: cursor } : {}) })) url.searchParams.set(key, value);
      let response;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (requests++ && pageDelayMs) await delay(pageDelayMs, undefined, { signal });
        response = await fetcher(url.href, { headers: { Accept: 'application/json', 'User-Agent': 'Solid-Data-Connection/1.0' }, maxBytes: 4 * 1024 * 1024, timeoutMs: 45000, internalOrigins: [], redirect: 'error', signal });
        if (response.ok || ![429, 500, 502, 503, 504].includes(response.status) || attempt === 2) break;
        await delay((attempt + 1) * 2000, undefined, { signal });
      }
      if (!response.ok) throw Error(`Source returned HTTP ${response.status}.`);
      const raw = await boundedRead(response, 4 * 1024 * 1024);
      bytes += raw.length;
      if (bytes > 128 * 1024 * 1024) throw Error('Provider run exceeds size limit.');
      let payload;
      try { payload = JSON.parse(raw); } catch { throw invalid(); }
      if (payload?.ok !== true || !Array.isArray(payload.body) || payload.body.length > 100) throw invalid();
      let lastTime = -Infinity;
      for (const row of payload.body) {
        const stamp = time(row?.measured_at);
        if (typeof row?.id !== 'string' || !row.id || !Number.isFinite(stamp) || stamp < time(window.from) || stamp >= time(window.to) || stamp < lastTime || row.device_id && row.device_id !== device.id || identities.has(row.id)) throw invalid();
        lastTime = stamp;
        identities.add(row.id);
        rows.push(row);
      }
      // Some ELEMENT versions return a cursor even for a short final page.
      // Follow it until an empty page or an explicit end, never guess from length.
      const next = payload.retrieve_after_id;
      if (!payload.body.length) return { rows, pending: null };
      if (next === undefined || next === null) {
        if (payload.body.length === 100) throw invalid();
        return { rows, pending: null };
      }
      if (typeof next !== 'string' || !/^[a-f0-9-]{1,128}$/i.test(next) || cursors.has(next)) throw invalid();
      cursors.add(next);
      cursor = next;
    }
    return { rows, pending: { from: window.from, to: window.to, cursor } };
  }

  for (const device of source.devices) {
    const file = bicycleFilename(device), existing = await readSaved(podFetch, targetUrl(targetBase, file), signal);
    const old = existing.raw ? existing.value : [];
    // Validate shape before any source fetch or planned write.
    mergeHistory(old, [], ['measured_at'], ['id']);
    let earliest = Infinity, latest = -Infinity;
    for (const row of old) {
      const stamp = time(row.measured_at);
      if (!Number.isFinite(stamp) || stamp > nowMs) throw invalid();
      earliest = Math.min(earliest, stamp); latest = Math.max(latest, stamp);
    }
    const historyStart = old.length ? earliest : nowMs - source.initialLookbackHours * HOUR;
    const initialUntil = old.length ? latest : Math.max(historyStart, nowMs - windowMs);
    const checkpoint = state.counters[device.id] || { file, historyStart: iso(historyStart), backfillBefore: iso(initialUntil), liveUntil: iso(initialUntil) };
    validateCheckpoint(checkpoint, file, nowMs);
    const incoming = [];
    const live = checkpoint.livePage || { from: iso(Math.max(time(checkpoint.historyStart), time(checkpoint.liveUntil) - overlapMs)), to: iso(Math.min(nowMs, time(checkpoint.liveUntil) + windowMs)) };
    if (time(live.from) < time(live.to)) {
      const fetched = await readWindow(device, live); incoming.push(...fetched.rows);
      checkpoint.livePage = fetched.pending;
      if (!fetched.pending) checkpoint.liveUntil = live.to;
    }
    const history = checkpoint.historyPage || { from: iso(Math.max(time(checkpoint.historyStart), time(checkpoint.backfillBefore) - windowMs)), to: checkpoint.backfillBefore };
    if (time(history.from) < time(history.to)) {
      const fetched = await readWindow(device, history); incoming.push(...fetched.rows);
      checkpoint.historyPage = fetched.pending;
      if (!fetched.pending) checkpoint.backfillBefore = history.from;
    }
    state.counters[device.id] = checkpoint;
    const merged = mergeHistory(old, incoming, ['measured_at'], ['id'], { allowHistorical: true });
    added += merged.added;
    // Re-merge with the latest resource during conditional writes, retaining all
    // concurrent additions. The state resource is written only after all arrays.
    operations.push({ op: 'append', path: file, rows: incoming, timestampFields: ['measured_at'], keyFields: ['id'], allowHistorical: true, ...(source.historyCompression === 'gzip' ? { compression: 'gzip' } : {}) });
    progress.push({ deviceId: device.id, liveUntil: checkpoint.liveUntil, historyCheckedFrom: checkpoint.backfillBefore, historyStart: checkpoint.historyStart, backfillPending: time(checkpoint.backfillBefore) > time(checkpoint.historyStart) || Boolean(checkpoint.historyPage), livePending: Boolean(checkpoint.livePage) || time(checkpoint.liveUntil) < nowMs });
  }
  state.updatedAt = iso(nowMs);
  operations.push({ op: 'write', path: BICYCLE_STATE_FILE, type: 'application/json', data: Buffer.from(JSON.stringify(state, null, 2)), expectedHash: saved.raw ? hash(saved.raw) : null });
  operations.bicycleResult = { requests, added, counters: progress, backfillPending: progress.some(p => p.backfillPending || p.livePending) };
  return operations;
}
