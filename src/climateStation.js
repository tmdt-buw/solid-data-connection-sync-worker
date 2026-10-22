import { connectionFetch } from './connectionFetch.js';
import { observationOptions, observationTime, observationWindow, resolveTimeUrl, recordsInWindow } from './observationCore.js';
import { observationState, planObservationWrites } from './observationStorage.js';
export const CLIMATE_WARNINGS = {
  current: 'Cismet is unavailable; historical readings were retained.',
  backfill: 'Historical retrieval is pending; current readings were saved. The checkpoint was not advanced.'
};
const sensors = [
  [1, 'temperature', 'Luft_Temperatur', '°C'], [2, 'relativeHumitity', 'Luft_Feuchte', '%'],
  [3, 'precipitation', 'Niederschlag_Menge', 'mm'], [4, 'windSpeed', 'Wind_Geschwindigkeit', 'm/s'],
  [5, 'windDirection', 'Wind_Richtung', '°'], [6, 'atmosphericPressure', 'Luft_Druck', 'hPa'],
  [10, 'Strahlung_Global', 'Strahlung_Global', 'W/m²'], [15, 'Boden_Temperatur_20cm', 'Boden_Temperatur_20cm', '°C'],
  [25, 'Oberflaeche_Temperatur_1', 'Oberflaeche_Temperatur_1', '°C'], [33, 'Stromversorgung_Spannung_Batterie', 'Stromversorgung_Spannung_Batterie', 'V'],
  [53, 'Luft_Druck_QNH', 'Luft_Druck_QNH', 'hPa']
];
const observation = (sensor, value, stamp, source) => ({ stationId: 104, sensorId: sensor[0], sensor: sensor[2], observedAt: stamp, value, unit: sensor[3], source });
export function cismetRecords(data) {
  const p = data?.type === 'FeatureCollection' && data.features?.find(f => f.properties?.stationId === 104)?.properties;
  if (!Array.isArray(p?.sensors)) throw Error('Invalid climate station response.');
  return p.sensors.flatMap(item => {
    const sensor = sensors.find(s => s[0] === item.id);
    if (!sensor || item.value === null || item.value === undefined) return [];
    let value = item.value;
    if (item.id === 5 && typeof value === 'string') {
      const direction = /^([0-9]+(?:\.[0-9]+)?)°(?:\s+[NSEWO]+)?$/.exec(value.trim());
      value = direction ? Number(direction[1]) : NaN;
      if (value < 0 || value > 360) throw Error('Invalid climate station response.');
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || item.unit !== sensor[3]) throw Error('Invalid climate station response.');
    return [observation(sensor, value, observationTime(item.timestamp, 'Europe/Berlin'), 'cismet')];
  });
}
export function heidelbergRecords(data) {
  if (!Array.isArray(data)) throw Error('Invalid climate station response.');
  return data.flatMap(item => {
    if (item.stationID?.value !== 104) throw Error('Invalid climate station response.');
    const stamp = observationTime(item.dateObserved?.value);
    return sensors.flatMap(sensor => {
      const value = item[sensor[1]]?.value;
      if (value === null || value === undefined) return [];
      if (typeof value !== 'number' || !Number.isFinite(value)) throw Error('Invalid climate station response.');
      return [observation(sensor, value, stamp, 'heidelberg')];
    });
  });
}
export async function prepareClimate({ source, sourceSecret, fetcher = connectionFetch, podFetch, targetBase, signal, now = new Date(), preview = false }) {
  if (!sourceSecret) throw Error('Enter the source API key.');
  const options = observationOptions({ recordTimestampPath: '/observedAt', recordKeyPaths: ['/stationId', '/sensorId'], recordTimeZone: 'UTC', incremental: true, ...source });
  const indexUrl = targetBase + 'weather-history.json';
  const { value: previous } = await observationState(podFetch, indexUrl, options);
  const window = observationWindow(previous, options, now), warnings = [];
  const request = async (url, key = false) => {
    const response = await fetcher(url, { headers: { Accept: 'application/json', ...(key ? { 'X-KLIMASRV-AUTH': sourceSecret } : {}) }, internalOrigins: [], redirect: 'error', timeoutMs: 45000, maxBytes: 32 * 1024 * 1024, signal });
    if (!response.ok) throw Error('Source returned HTTP ' + response.status + '.');
    return response.json();
  };
  let current, currentRows = [], archiveRows = [], checkpoint = false;
  try { current = await request('https://tiles.cismet.de/klimastation/klimastation.json'); currentRows = cismetRecords(current); }
  catch (error) { if (preview) throw error; current = undefined; warnings.push(CLIMATE_WARNINGS.current); }
  const due = preview || !previous?.lastBackfillAttemptAt || new Date(now) - Date.parse(previous.lastBackfillAttemptAt) >= source.backfillIntervalMinutes * 60000 || (previous.lastBackfillSucceeded !== false && new Date(now) - Date.parse(previous.coveredUntil || window.startedFrom) > options.windowHours * 3600000);
  if (due) {
    try {
      const url = resolveTimeUrl('https://klima.rgeo.de/api/bulk_readings?station=104&from_timestamp={from}', window);
      archiveRows = recordsInWindow(heidelbergRecords(await request(url, true)), options, window);
      checkpoint = true;
    } catch (error) { if (preview) throw error; warnings.push(CLIMATE_WARNINGS.backfill); }
  }
  if (!currentRows.length && !checkpoint) throw Error('Climate sources are unavailable. Existing data was retained.');
  const plan = await planObservationWrites(podFetch, indexUrl, [...archiveRows, ...currentRows], options, { window, checkpoint, compression: source.historyCompression || 'json',
    metadata: { stationId: 104, ...(due ? { lastBackfillAttemptAt: new Date(now).toISOString(), lastBackfillSucceeded: checkpoint } : {}), ...(checkpoint ? { lastBackfillAt: new Date(now).toISOString() } : {}) } });
  const operations = current ? [{ op: 'write', path: 'current.geojson', type: 'application/geo+json', data: Buffer.from(JSON.stringify(current, null, 2)) }, ...plan.operations] : plan.operations;
  operations.warnings = warnings;
  operations.observationResult = { added: plan.added, duplicates: plan.duplicates, coveredUntil: plan.state.coveredUntil, backfillPending: Boolean(plan.state.coveredUntil && Date.parse(plan.state.coveredUntil) < new Date(now).getTime() - options.overlapMinutes * 60000) || !plan.state.coveredUntil };
  return operations;
}
