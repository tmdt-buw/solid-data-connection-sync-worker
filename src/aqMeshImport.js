import { connectionFetch } from './connectionFetch.js';
import { boundedRead } from './importStorage.js';

export const AQ_MESH_CONTEXT = 'https://context.udsp.wuppertal.de/main-context.jsonld';
export const AQ_MESH_ENDPOINT = 'https://api.udsp.wuppertal.de/stellio/public/umwelt/ngsi-ld/v1/entities/';
export const AQ_MESH_ERRORS = [
  'Invalid AQ Mesh response. Existing data was retained.',
  'AQ Mesh has no valid observation timestamp. Existing data was retained.',
  'AQ Mesh source is unavailable. Existing data was retained.',
  'AQ Mesh TLS connection failed. Existing data was retained.'
];

// Do not expand remote JSON-LD contexts or guess units. Retain the complete
// source entity and use only its measurement timestamps, never the polling time.
const timeKeys = new Set(['observedAt', 'dateObserved', 'dateObservedFrom', 'dateObservedTo', 'timeStamp']);
function observationTime(entity) {
  let latest = -Infinity;
  const date = value => {
    if (Array.isArray(value)) { for (const item of value) date(item); }
    else if (value && typeof value === 'object') date(value.value ?? value['@value']);
    else if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
      // UDSP uses a space before the time. Normalize only the parsed copy;
      // retain the provider entity and its explicit offset without guessing.
      const normalized = value.replace(' ', 'T');
      const calendar = new Date(normalized.slice(0, 10) + 'T00:00:00Z');
      if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== normalized.slice(0, 10) || Number(normalized.slice(11, 13)) > 23) return;
      const time = Date.parse(normalized);
      if (Number.isFinite(time)) latest = Math.max(latest, time);
    }
  };
  const visit = (value, depth = 0) => {
    if (depth > 24) throw Error(AQ_MESH_ERRORS[0]);
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); }
    else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) {
      if (timeKeys.has(key.split(/[\/#]/).pop())) date(item);
      else if (key !== '@context') visit(item, depth + 1);
    }
  };
  visit(entity);
  if (!Number.isFinite(latest)) throw Error(AQ_MESH_ERRORS[1]);
  return new Date(latest).toISOString();
}

export async function prepareAqMesh({ source, fetcher = connectionFetch, signal } = {}) {
  if (!source || !/^urn:ngsi-ld:W_ENV_AQMesh_[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(source.entityId) ||
      typeof source.tenant !== 'string' || !source.tenant.trim() || source.tenant.length > 120 || /[\x00-\x1f\x7f]/.test(source.tenant) ||
      !['json', 'gzip'].includes(source.historyCompression)) throw Error('Invalid source settings.');
  const url = AQ_MESH_ENDPOINT + source.entityId;
  let response;
  try {
    response = await fetcher(url, {
      headers: {
        'NGSILD-Tenant': source.tenant,
        Link: `<${AQ_MESH_CONTEXT}>; rel="http://www.w3.org/ns/json-ld#context"; type="application/ld+json"`,
        Accept: 'application/ld+json, application/json',
        'User-Agent': 'Solid-Data-Connection/1.0'
      },
      signal, timeoutMs: 90000, maxBytes: 4 * 1024 * 1024,
      internalOrigins: []
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    const tls = /TLS|SSL|CERT|EPROTO/.test(error?.code || '');
    throw Error(AQ_MESH_ERRORS[tls ? 3 : 2]);
  }
  if (!response.ok) throw Error(`Source returned HTTP ${response.status}.`);
  let entity;
  try {
    entity = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await boundedRead(response, 4 * 1024 * 1024)));
  } catch { throw Error(AQ_MESH_ERRORS[0]); }
  if (!entity || Array.isArray(entity) || typeof entity !== 'object' || entity.id !== source.entityId ||
      !(typeof entity.type === 'string' && entity.type || Array.isArray(entity.type) && entity.type.length && entity.type.every(t => typeof t === 'string' && t))) {
    throw Error(AQ_MESH_ERRORS[0]);
  }
  return [{
    op: 'append', path: 'sensor_' + source.entityId.slice('urn:ngsi-ld:'.length) + '.json',
    rows: [{ observedAt: observationTime(entity), entity }],
    timestampFields: ['observedAt'], keyFields: [], allowHistorical: true,
    // A whole-entity content key keeps corrections and independently updated
    // attributes even when their latest observation timestamp is unchanged.
    ...(source.historyCompression === 'gzip' ? { compression: 'gzip' } : {})
  }];
}
