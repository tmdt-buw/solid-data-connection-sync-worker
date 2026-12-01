import { prepareBicycle } from './bicycleImport.js';
import { prepareClimate } from './climateStation.js';
import { prepareAqMesh } from './aqMeshImport.js';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { connectionFetch } from './connectionFetch.js';
import { writeImportResource, ensureImportBase } from './importStorage.js';
import { validateSource } from './importTemplates.js';

const PYTHON_COMMAND =
  process.env.PYTHON_BIN ||
  (process.platform === 'win32' ? 'python' : 'python3');

export const GOOGLE_HEALTH_MANAGED_ENABLED = process.env.GOOGLE_HEALTH_MANAGED_ENABLED === 'true';

export const PROVIDERS = Object.freeze({
  ...(GOOGLE_HEALTH_MANAGED_ENABLED ? { 'personal-google-health': { name: 'Personal Google Health', hosts: ['health.googleapis.com'], group: 'personal-health' } } : {}),
  'wuppertal-environmental': { name: 'Wuppertal - Weather and water stations', hosts: ['hochwasserportal.wupperverband.de', 'fluggs.wupperverband.de', 'www.no2-wuppertal.de', 'opendata.dwd.de'], group: 'environmental' },
  'wuppertal-climate': { name: 'Wuppertal - Climate station', hosts: ['tiles.cismet.de', 'klima.rgeo.de'], group: 'climate' },
  'udsp-aq-mesh': { name: 'Wuppertal - AQ Mesh air stations', hosts: ['api.udsp.wuppertal.de'], group: 'udsp' },
  udsp: {
    name: 'Wuppertal - UDSP sensors',
    hosts: ['api.udsp.wuppertal.de'],
    group: 'udsp'
  },
  bicycle: {
    name: 'Wuppertal - Bicycle counters',
    hosts: ['element-iot.com'],
    group: 'bicycle'
  },
  openmeteo: {
    name: 'Open-Meteo - Weather and air quality',
    hosts: ['api.open-meteo.com', 'air-quality-api.open-meteo.com'],
    group: 'health'
  },
  bbk: {
    name: 'BBK / NINA - Warnings',
    hosts: ['warnung.bund.de'],
    group: 'health'
  },
  'sensor-community': {
    name: 'Sensor.Community - Measurements and GeoJSON',
    hosts: ['data.sensor.community'],
    group: 'health'
  },
  pegelonline: {
    name: 'PEGELONLINE - Water levels',
    hosts: ['www.pegelonline.wsv.de'],
    group: 'health'
  },
  uba: {
    name: 'Umweltbundesamt - Air quality',
    hosts: ['luftdaten.umweltbundesamt.de'],
    group: 'health'
  },
  'dwd-health-alerts': {
    name: 'DWD - Health alerts',
    hosts: ['opendata.dwd.de'],
    group: 'health'
  },
  'dwd-daily-climate': {
    name: 'DWD - Daily climate (ZIP → CSV)',
    hosts: ['opendata.dwd.de'],
    group: 'health'
  }
});
export async function prepareImport(provider, {
  sourceSecret = '',
  source = {},
  fetcher = connectionFetch,
  signal, podFetch, targetBase, preview = false, now
} = {}) {
  if (!Object.hasOwn(PROVIDERS, provider)) throw Error('Unknown import provider.');
  const settings = validateSource(provider, source);
  if (provider === 'udsp-aq-mesh') return prepareAqMesh({ source: settings, fetcher, signal });
  if (provider === 'bicycle') return prepareBicycle({ source: settings, sourceSecret, fetcher, signal, podFetch, targetBase, now });
  if (provider === 'wuppertal-climate') return prepareClimate({ source: settings, sourceSecret, fetcher, signal, podFetch, targetBase, preview, now });


  const child = spawn(PYTHON_COMMAND, [
    '-B',
    fileURLToPath(new URL('./importProviders/runner.py', import.meta.url))
  ], {
    env: {
      PATH: process.env.PATH,
      LANG: 'C.UTF-8',
      TZ: 'UTC'
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    signal
  });


  const lines = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity
  });
  let failed,
    requestCount = 0,
    totalBytes = 0,
    outputBytes = 0,
    diagnostic = "";
  const operations = [];
  const outputPaths = new Set();
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(Error('Provider preparation failed. ' + diagnostic)));
  });
  // Attach a handler immediately: spawn failures may precede the first response.
  done.catch(() => {});
  child.stderr.on("data", chunk => {
    diagnostic = (diagnostic + chunk.toString()).slice(0, 300);
  });
  child.stdin.on('error', () => {});
  const abort = new AbortController();
  const cancel = () => abort.abort();
  signal?.addEventListener('abort', cancel, {
    once: true
  });
  const timer = setTimeout(() => {
    abort.abort();
    child.kill();
  }, 12 * 60 * 1000);
  child.stdin.write(JSON.stringify({
    provider,
    source: settings
  }) + '\n');
  try {
    for await (const line of lines) {
      if (line.length > 48 * 1024 * 1024) throw Error('Provider message exceeds size limit.');
      const msg = JSON.parse(line);
      let answer = {
        ok: true
      };
      if (msg.op === 'fetch') {
        if (++requestCount > 100) throw Error('Too many provider requests.');
        const url = new URL(msg.url);
        if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || !PROVIDERS[provider].hosts.includes(url.hostname)) throw Error('Provider source is not allowed.');
        if (provider === 'bicycle') {
          if (!sourceSecret) throw Error('Provider credential is missing.');
          url.searchParams.set('auth', sourceSecret);
        }
        let r;
        for (let attempt = 0; attempt < 3; attempt++) {
          r = await fetcher(url.href, {
            headers: {
              ...msg.headers,
              'User-Agent': 'Solid-Data-Connection/1.0',
              'Accept': 'application/json, text/plain, */*'
            },
            maxBytes: 32 * 1024 * 1024,
            timeoutMs: Math.min(msg.timeout || 90, 180) * 1000,
            signal: abort.signal,
            internalOrigins: []
          });
          if (r.ok || ![429, 500, 502, 503, 504].includes(r.status) || attempt === 2) break;
          await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 2000));
        }
        if (!r.ok) throw Error(`Source returned HTTP ${r.status}.`);
        const bytes = Buffer.from(await r.arrayBuffer());
        totalBytes += bytes.length;
        if (totalBytes > 128 * 1024 * 1024) throw Error('Provider run exceeds size limit.');
        answer.data = bytes.toString('base64');
      } else if (['write', 'append'].includes(msg.op)) {
        if (['udsp', 'wuppertal-environmental'].includes(provider) && msg.op === 'append' && settings.historyCompression === 'gzip') msg.compression = 'gzip';
        if (operations.length >= 200 || outputPaths.has(msg.path)) throw Error('Invalid provider output set.');
        if (msg.op === 'write') msg.data = Buffer.from(msg.data, 'base64');
        outputBytes += msg.op === 'write' ? msg.data.length : Buffer.byteLength(JSON.stringify(msg.rows));
        if (outputBytes > 128 * 1024 * 1024) throw Error('Provider output exceeds size limit.');
        operations.push(msg);
        outputPaths.add(msg.path);
      } else throw Error('Unsupported provider operation.');
      child.stdin.write(JSON.stringify(answer) + '\n');
    }
    await done;
    if (!operations.length) throw Error('Provider returned no resources.');
    return operations;
  } catch (error) {
    failed = error;
    child.kill();
    throw error;
  } finally {
    clearTimeout(timer);
    abort.abort();
    signal?.removeEventListener('abort', cancel);
    child.stdin.end();
    if (failed) await done.catch(() => {});
  }
}
export async function runImport(row, {
  podFetch,
  sourceSecret,
  backupDir,
  signal,
  fetcher,
  authorizationStore,
  googleClientSecret,
  googleHealthRunner
} = {}) {
  if (row.provider === 'personal-google-health') {
    if (!GOOGLE_HEALTH_MANAGED_ENABLED) throw Error('Google Health managed imports are disabled.');
    const runner = googleHealthRunner ?? (await import('./googleHealthManagedAdapter.js')).runGoogleHealthManagedImport;
    return runner(row, { podFetch, authorizationStore, clientSecret: googleClientSecret, backupDir, signal, fetcher: fetcher ?? fetch });
  }
  const operations = await prepareImport(row.provider, {
    source: row.source || {},
    podFetch, targetBase: row.targetBase,
    sourceSecret,
    signal,
    fetcher
  });
  const results = [];
  await ensureImportBase(podFetch, row.targetBase, row.ownerWebId, signal);
  for (const operation of operations) {
    if (signal?.aborted) throw Error('Import stopped.');
    results.push(await writeImportResource(podFetch, row.targetBase, operation, backupDir, signal));
  }
  return {
    files: results.length,
    changed: results.filter(r => r.changed).length,
    added: results.reduce((n, r) => n + (r.added || 0), 0),
    resources: results,
    ...(operations.bicycleResult ? { bicycle: operations.bicycleResult } : {}),
    ...(operations.warnings ? { warnings: operations.warnings, observation: operations.observationResult } : {})
  };
}
