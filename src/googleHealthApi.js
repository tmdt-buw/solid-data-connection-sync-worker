// Google Health API v4 transport. No tokens are persisted in this module.
const API_ROOT = 'https://health.googleapis.com/v4/users/me/';
const ALLOWED = Object.freeze({ steps: 'steps', calories: 'total-calories', heartRate: 'heart-rate' });
const MAX_PAGES = 20;
const MAX_BYTES = 4 * 1024 * 1024;

export function googleHealthDataType(metric) {
  if (!Object.hasOwn(ALLOWED, metric)) throw new Error('Unsupported Google Health metric.');
  return ALLOWED[metric];
}

async function responseJson(response) {
  if (!response.ok) throw new Error(`Google Health API request failed (HTTP ${response.status}).`);
  const length = response.headers?.get?.('content-length');
  if (length && Number(length) > MAX_BYTES) throw new Error('Google Health response too large.');
  const raw = await response.text();
  if (Buffer.byteLength(raw) > MAX_BYTES) throw new Error('Google Health response too large.');
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('Invalid Google Health API JSON.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid Google Health API response.');
  return parsed;
}

export async function readGoogleHealthRollups({ metric, accessToken, startTime, endTime, fetcher = fetch, signal }) {
  const type = googleHealthDataType(metric);
  if (typeof accessToken !== 'string' || !accessToken || /[\r\n]/.test(accessToken)) throw new Error('Missing Google access token.');
  const start = Date.parse(startTime);
  const end = Date.parse(endTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > 7 * 86400000) throw new Error('Invalid Google Health time window.');
  const seen = new Set();
  const points = [];
  let pageToken;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL('dataTypes/' + type + '/dataPoints:rollUp', API_ROOT);
    const response = await fetcher(url.href, {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ range: { startTime, endTime }, windowSize: '300s', pageSize: 1000, ...(pageToken && { pageToken }) }),
    });
    const body = await responseJson(response);
    if (Object.keys(body).some(key => !['rollupDataPoints', 'nextPageToken'].includes(key))) throw Error('Invalid Google Health rollup response.');
    const rows = body.rollupDataPoints === undefined ? [] : body.rollupDataPoints;
    if (!Array.isArray(rows) || rows.length > 1000 || points.length + rows.length > 50000) throw Error('Invalid Google Health rollup data points.');
    points.push(...rows);
    if (!body.nextPageToken) return points;
    if (typeof body.nextPageToken !== 'string' || body.nextPageToken.length > 2048 || seen.has(body.nextPageToken)) throw new Error('Invalid Google Health pagination token.');
    seen.add(body.nextPageToken);
    pageToken = body.nextPageToken;
  }
  throw new Error('Google Health pagination limit exceeded.');
}
