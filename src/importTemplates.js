import fs from 'node:fs';
import { PROVIDERS } from './importRunner.js';
const text = (key, label, value, extra = {}) => ({
  key,
  label,
  type: 'text',
  default: value,
  ...extra
});
const number = (key, label, value, min, max) => ({
  key,
  label,
  type: 'number',
  default: value,
  min,
  max
});
const location = [number('latitude', 'Latitude', 51.2562, -90, 90), number('longitude', 'Longitude', 7.1508, -180, 180)];
const locationName = text('locationName', 'Location name in filenames', 'wuppertal', {
  pattern: '^[a-z0-9][a-z0-9_-]{0,59}$',
  stable: true
});
const devices = JSON.parse(fs.readFileSync(new URL('./importProviders/devices.json', import.meta.url), 'utf8'));
const historyCompression = { key: 'historyCompression', label: 'History storage', type: 'select', default: 'json', options: [
  { value: 'json', label: 'JSON' }, { value: 'gzip', label: 'Gzip with existing JSON links retained' }
] };
const environmentalStations = JSON.parse(fs.readFileSync(new URL('./importProviders/environmental-stations.json', import.meta.url), 'utf8'));
const fields = {
  'wuppertal-environmental': [
    { key: 'station', label: 'Station', type: 'select', default: 'wupper-barmen', stable: true, options: Object.values(environmentalStations).map(s => ({ value: s.id, label: s.name })) },
    number('lookbackDays', 'Historical retrieval (days)', 14, 1, 31),
    { ...historyCompression, default: 'gzip' }
  ],
  'udsp-aq-mesh': [text('entityId', 'Station entity ID', 'urn:ngsi-ld:W_ENV_AQMesh_1932', {
    pattern: '^urn:ngsi-ld:W_ENV_AQMesh_[A-Za-z0-9][A-Za-z0-9_-]{0,63}$', stable: true
  }), text('tenant', 'Tenant', 'testumwelt', { stable: true }), { ...historyCompression, default: 'gzip' }],
  'wuppertal-climate': [number('initialLookbackHours', 'Initial history (hours)', 24, 1, 744), number('windowHours', 'Maximum time window (hours)', 6, 1, 168), number('overlapMinutes', 'Overlap (minutes)', 30, 0, 1440), number('backfillIntervalMinutes', 'Historical retrieval interval (minutes)', 60, 10, 10080)],
  udsp: [text('sourceUrl', 'Source URL', 'https://api.udsp.wuppertal.de/stellio/public/umwelt/ngsi-ld/v1/entities?type=IOPlant&options=keyValues'), text('tenant', 'Tenant', 'testumwelt')],
  bicycle: [{
    key: 'devices',
    label: 'Counters',
    type: 'devices',
    default: Object.entries(devices).map(([name, id]) => ({
      name,
      id
    }))
  }, number('initialLookbackHours', 'Initial history (hours)', 168, 1, 8760), number('windowHours', 'Maximum time window (hours)', 24, 1, 168), number('overlapMinutes', 'Overlap (minutes)', 60, 0, 1440)],
  openmeteo: [...location, locationName],
  bbk: [text('regionCode', 'Region code (ARS)', '051240000000', {
    pattern: '^\\d{12}$',
    stable: true
  })],
  'sensor-community': [...location, locationName, number('radiusKm', 'Radius in kilometres', 10, 1, 100)],
  pegelonline: [...location, locationName, number('radiusKm', 'Radius in kilometres', 40, 1, 200), number('maxStations', 'Maximum stations', 6, 1, 10)],
  uba: [...location, text('city', 'City', 'Wuppertal'), number('radiusKm', 'Radius in kilometres', 0, 0, 100)],
  'dwd-health-alerts': [],
  'personal-google-health': [],
  'dwd-daily-climate': [...location, text('city', 'City', 'Wuppertal'), number('radiusKm', 'Radius in kilometres', 20, 1, 100), number('maxStations', 'Maximum stations', 5, 1, 10)]
};
export function importTemplates() {
  return Object.entries(PROVIDERS).filter(([id]) => id !== 'personal-google-health').map(([id, p]) => ({
    id,
    name: p.name,
    fields: fields[id],
    requiresSourceSecret: ['bicycle', 'wuppertal-climate'].includes(id),
    defaultSchedule: {
      kind: 'interval',
      seconds: ['udsp', 'udsp-aq-mesh', 'bicycle', 'wuppertal-climate', 'wuppertal-environmental'].includes(id) ? 600 : id === 'dwd-daily-climate' ? 86400 : id === 'dwd-health-alerts' ? 10800 : 3600
    }
  }));
}
for (const id of ['udsp', 'bicycle', 'wuppertal-climate']) fields[id].push(historyCompression);
export function validateSource(provider, input = {}) {
  if (!Object.hasOwn(fields, provider) || !input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !fields[provider].some(f => f.key === k))) throw Error('Invalid source settings.');
  const result = {};
  for (const field of fields[provider]) {
    const value = input[field.key] ?? structuredClone(field.default);
    if (field.type === 'select') {
      if (!field.options.some(option => option.value === value)) throw Error('Invalid source settings.');
    } else if (field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < field.min || value > field.max || ['maxStations', 'overlapMinutes', 'backfillIntervalMinutes', 'lookbackDays'].includes(field.key) && !Number.isInteger(value)) throw Error('Invalid source settings.');
    } else if (field.type === 'devices') {
      if (!Array.isArray(value) || !value.length || value.length > 25) throw Error('Select between 1 and 25 counters.');
      const ids = new Set(),
        names = new Set();
      for (const item of value) {
        if (!item || Object.keys(item).some(k => !['name', 'id'].includes(k)) || typeof item.name !== 'string' || !/^[\p{L}\p{N} _.-]{1,80}$/u.test(item.name) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(item.id) || ids.has(item.id.toLowerCase()) || names.has(item.name)) throw Error('Invalid or duplicate counter.');
        ids.add(item.id.toLowerCase());
        names.add(item.name);
      }
    } else {
      if (typeof value !== 'string' || !value.trim() || value.length > (field.key === 'sourceUrl' ? 2000 : 120) || /[\x00-\x1f\x7f]/.test(value) || field.pattern && !new RegExp(field.pattern).test(value)) throw Error('Invalid source settings.');
      if (field.key === 'sourceUrl') {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.hostname !== 'api.udsp.wuppertal.de' || url.username || url.password || url.port || url.hash || [...url.searchParams.keys()].some(k => /auth|token|key|secret|password/i.test(k))) throw Error('Source URL must use the supported provider without credentials.');
      }
    }
    result[field.key] = value;
  }
  if (provider === 'bicycle' && result.overlapMinutes >= result.windowHours * 60) throw Error('Invalid source settings.');
  return result;
}
export function preserveSourcePaths(provider, previous, next) {
  const old = validateSource(provider, previous);
  if (old.historyCompression === 'gzip' && next.historyCompression !== 'gzip') throw Error('Gzip history cannot be disabled while existing readers use it.');
  for (const f of fields[provider]) if (f.stable && old[f.key] !== next[f.key]) throw Error('Existing output names must be preserved. Create a separate import for a new location.');
  if (provider === 'bicycle') {
    for (const item of next.devices) {
      const existing = old.devices.find(d => d.id.toLowerCase() === item.id.toLowerCase());
      if (existing && (existing.name !== item.name || existing.id !== item.id)) throw Error('Existing counter filenames must be preserved.');
    }
  }
}
