import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeGzipHistory } from './importGzip.js';
import { mergeHealthTurtleResource } from './healthPodMerge.js';
const MAX = 128 * 1024 * 1024;
export const hash = value => createHash('sha256').update(value).digest('hex');
export async function ensureImportBase(fetcher, base, ownerWebId, signal) {
  const owner = new URL(ownerWebId),
    root = owner.origin + owner.pathname.split('/profile/')[0] + '/';
  if (!base.startsWith(root) || !base.endsWith('/')) throw Error('Invalid import target.');
  const call = (url, init = {}) => fetcher(url, {
    ...init,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000)
  });
  const missing = [];
  let current = base;
  while (true) {
    const response = await call(current, {
      method: 'HEAD'
    });
    if (response.ok) break;
    if (response.status !== 404 || current === root) throw Error('Pod container is not accessible.');
    missing.push(current);
    current = new URL('../', current).href;
    if (!current.startsWith(root)) throw Error('Invalid import target.');
  }
  for (const container of missing.reverse()) {
    const response = await call(container, {
      method: 'PUT',
      headers: {
        'Content-Type': 'text/turtle',
        'If-None-Match': '*'
      },
      body: ''
    });
    if (!response.ok && response.status !== 412) throw Error(`Pod container creation returned HTTP ${response.status}.`);
  }
}
export function targetUrl(base, relative) {
  const root = new URL(base);
  if (root.protocol !== 'https:' || root.username || root.password || root.search || root.hash || !root.pathname.endsWith('/')) throw Error('Invalid import target.');
  if (typeof relative !== 'string' || !relative || /[\\?#\x00-\x20]/.test(relative)) throw Error('Invalid import path.');
  const decoded = decodeURIComponent(relative);
  if (decoded.split('/').some(p => !p || p === '.' || p === '..') || /[\\%]/.test(decoded)) throw Error('Invalid import path.');
  const url = new URL(relative, root);
  if (!url.href.startsWith(root.href) || url.href === root.href) throw Error('Import path leaves target.');
  return url.href;
}
export async function boundedRead(response, max = MAX) {
  if (Number(response.headers.get('content-length')) > max) throw Error('Import resource exceeds size limit.');
  const chunks = [];
  let size = 0;
  if (response.body) for await (const chunk of response.body) {
    size += chunk.length;
    if (size > max) throw Error('Import resource exceeds size limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
export function mergeHistory(existing, incoming, timestampFields, keyFields, { allowHistorical = false } = {}) {
  if (!Array.isArray(existing) || !Array.isArray(incoming) || [...existing, ...incoming].some(r => !r || typeof r !== 'object' || Array.isArray(r))) throw Error('Existing history is not a JSON record array.');
  const timestamp = row => {
    for (const f of timestampFields) {
      let v = row[f];
      if (v && typeof v === 'object') v = v.observedAt || v.value;
      const t = typeof v === 'string' ? Date.parse(v) : NaN;
      if (Number.isFinite(t)) return t;
    }
    return NaN;
  };
  const key = row => {
    for (const k of keyFields) if (typeof row[k] === 'string' && row[k] || Number.isInteger(row[k])) return k + ':' + row[k];
    return hash(canonical(row));
  };
  const keys = new Set(existing.map(key));
  let latest = -Infinity;
  for (const row of existing) {
    const t = timestamp(row);
    if (Number.isFinite(t)) latest = Math.max(latest, t);
  }
  const added = [];
  for (const row of [...incoming].sort((a, b) => timestamp(a) - timestamp(b))) {
    const time = timestamp(row),
      id = key(row);
    if (!Number.isFinite(time)) throw Error('Source record has no valid timestamp.');
    if ((!allowHistorical && time <= latest) || keys.has(id)) continue;
    added.push(row);
    keys.add(id);
  }
  // Keep every existing record, its order and fields. Historical additions are opt-in.
  return {
    rows: existing.concat(added),
    added: added.length
  };
}
export async function writeImportResource(fetcher, base, operation, backupDir, signal) {
  if (operation.compression === 'gzip') return writeGzipHistory(fetcher, base, operation, backupDir, signal);
  const url = targetUrl(base, operation.path);
  const call = (target, init = {}) => fetcher(target, {
    headers: { Accept: target.endsWith('.gz') ? 'application/gzip, application/x-gzip, application/octet-stream' : '*/*' },
    ...init,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000)
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    const prior = await call(url);
    if (prior.status === 404 && operation.op === 'merge-health-turtle') throw Error('The authorized interval file is missing.');
    if (!prior.ok && prior.status !== 404) throw Error(`Pod read returned HTTP ${prior.status}.`);
    const before = prior.ok ? await boundedRead(prior) : null,
      etag = prior.headers.get('etag');
    if (Object.hasOwn(operation, 'expectedHash') && operation.expectedHash !== (before ? hash(before) : null)) throw Error('Observation history changed concurrently; retry the import.');
    if (prior.ok && (!etag || etag.startsWith('W/'))) throw Error('Pod did not supply a strong ETag.');
    let body = operation.data,
      added = operation.addedRecords || 0;
    if (operation.op === 'merge-health-turtle') {
      body = mergeHealthTurtleResource(before === null ? null : before.toString('utf8'), operation);
    }
    if (operation.op === 'append') {
      const result = mergeHistory(before ? JSON.parse(before) : [], operation.rows, operation.timestampFields, operation.keyFields, { allowHistorical: operation.allowHistorical === true });
      added = result.added;
      if (!added) return {
        path: operation.path,
        changed: false,
        records: result.rows.length,
        added: 0
      };
      body = Buffer.from(JSON.stringify(result.rows, null, 2));
    }
    if (!Buffer.isBuffer(body) || body.length > MAX) throw Error('Import output exceeds size limit.');
    if (before?.equals(body)) return {
      path: operation.path,
      changed: false,
      added: 0
    };
    if (operation.mode === 'create' && before) throw Error('Snapshot already exists with different content.');
    await fs.mkdir(backupDir, {
      recursive: true,
      mode: 0o700
    });
    const id = hash(url + '\n' + etag),
      meta = {
        url,
        etag,
        exists: Boolean(before),
        sha256: before ? hash(before) : null,
        after: hash(body)
      };
    if (before && operation.op !== 'merge-health-turtle') await fs.writeFile(path.join(backupDir, id + '.before'), before, {
      mode: 0o600,
      flag: 'wx'
    }).catch(e => {
      if (e.code !== 'EEXIST') throw e;
    });
    await fs.appendFile(path.join(backupDir, 'manifest.jsonl'), JSON.stringify(meta) + '\n', {
      mode: 0o600
    });
    // Parent containers are created with create-only semantics, inside the fixed root.
    const parts = operation.path.split('/');
    parts.pop();
    let container = base;
    for (const part of parts) {
      container += part + '/';
      const exists = await call(container, {
        method: 'HEAD'
      });
      if (exists.ok) continue;
      if (exists.status !== 404) throw Error('Pod container is not accessible.');
      const r = await call(container, {
        method: 'PUT',
        headers: {
          'Content-Type': 'text/turtle',
          'If-None-Match': '*'
        },
        body: ''
      });
      if (!r.ok && r.status !== 412) throw Error(`Pod container creation returned HTTP ${r.status}.`);
    }
    const result = await call(url, {
      method: 'PUT',
      headers: {
        'Content-Type': operation.type || 'application/json',
        ...(before ? {
          'If-Match': etag
        } : {
          'If-None-Match': '*'
        })
      },
      body
    });
    if (result.status === 412) continue;
    if (!result.ok) throw Error(`Pod write returned HTTP ${result.status}.`);
    const verified = await call(url);
    if (!verified.ok || hash(await boundedRead(verified)) !== hash(body)) throw Error('Pod write verification failed.');
    return {
      path: operation.path,
      changed: true,
      added,
      bytes: body.length,
      sha256: hash(body)
    };
  }
  throw Error('Pod resource changed concurrently; import stopped.');
}
