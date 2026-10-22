#!/usr/bin/env node
/** Explicit operator migration. Reads only existing Pod histories, never
 * upstream observations. The ordinary scheduler lease excludes another writer. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Session } from '@inrupt/solid-client-authn-node';
import { getSolidDataset, getContainedResourceUrlAll } from '@inrupt/solid-client';
import { ImportStore, validateImport } from '../src/managedImports.js';
import { config } from '../src/config.js';
import { openConnectionSecret } from '../src/connectionSecrets.js';
import { validateSource } from '../src/importTemplates.js';
import { boundedRead, hash, writeImportResource } from '../src/importStorage.js';
import { observationOptions } from '../src/observationCore.js';
import { planObservationWrites } from '../src/observationStorage.js';

let input = '';
for await (const chunk of process.stdin) { input += chunk; if (input.length > 4096) throw Error('Input exceeds limit.'); }
const request = JSON.parse(input), store = new ImportStore();
let session;
try {
  if (request.namespace !== (config.connectionNamespace || '')) throw Error('Wrong instance namespace.');
  const row = store.get(request.id);
  if (!row || !['udsp', 'bicycle', 'wuppertal-climate'].includes(row.provider)) throw Error('Unsupported import.');
  validateImport(row);
  const run = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID();
  if (!store.claim(row.id, run)) throw Error('Import is running.');
  const backup = path.join(path.dirname(config.dbPath), 'import-backups', row.id, 'gzip-migration-' + run);
  try {
    await fs.mkdir(backup, { recursive: true, mode: 0o700 });
    // Encrypted original definition and status are recovery data, never stdout.
    await fs.writeFile(path.join(backup, 'definition.before.json'), JSON.stringify(row), { mode: 0o600, flag: 'wx' });
    const credentials = JSON.parse(openConnectionSecret(row.credentials, row.ownerWebId, 'import-' + row.id));
    session = new Session();
    await session.login({ oidcIssuer: credentials.issuer, clientId: credentials.clientId, clientSecret: credentials.clientSecret });
    if (session.info.webId !== row.ownerWebId) throw Error('Import credential owner differs.');
    const fetcher = session.fetch.bind(session);
    let operations;
    if (row.provider === 'wuppertal-climate') {
      const options = observationOptions({ recordTimestampPath: '/observedAt', recordKeyPaths: ['/stationId', '/sensorId'], recordTimeZone: 'UTC' });
      const plan = await planObservationWrites(fetcher, row.targetBase + 'weather-history.json', [], options, { compression: 'gzip' });
      operations = plan.operations;
    } else {
      const urls = getContainedResourceUrlAll(await getSolidDataset(row.targetBase, { fetch: fetcher }));
      operations = [];
      for (const url of urls.sort()) {
        if (new URL('.', url).href !== row.targetBase) continue;
        const name = url.slice(row.targetBase.length);
        if (!(row.provider === 'udsp' ? /^sensor_[a-f0-9-]+\.json$/i : /^bicycle_[^/]+\.json$/).test(name)) continue;
        const response = await fetcher(url, { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(90000) });
        if (!response.ok) throw Error('Existing history is not accessible.');
        const data = await boundedRead(response);
        operations.push({ op: 'write', path: name, type: 'application/json', compression: 'gzip', data, expectedHash: hash(data) });
      }
    }
    if (!operations.length || operations.length > 200) throw Error('Unexpected history file count.');
    // Persist the selected format before writes. A failed migration can then be
    // resumed by the normal scheduler without leaving a frozen gzip mirror.
    const { state, leaseUntil, ...definition } = row;
    definition.source = validateSource(row.provider, { ...row.source, historyCompression: 'gzip' });
    store.db.prepare('UPDATE imports SET definition=? WHERE id=?').run(JSON.stringify(definition), row.id);
    const resources = [];
    for (const operation of operations) resources.push(await writeImportResource(fetcher, row.targetBase, operation, backup));
    const migration = { status: 'success', finishedAt: new Date().toISOString(), files: resources.filter(r => r.compression === 'gzip').length, resources };
    store.state(row.id, { ...store.get(row.id).state, gzipMigration: migration });
    await fs.writeFile(path.join(backup, 'result.json'), JSON.stringify(migration, null, 2), { mode: 0o600 });
    console.log(JSON.stringify({ id: row.id, provider: row.provider, ...migration }));
  } finally { store.db.prepare('UPDATE imports SET lease_until=0 WHERE id=?').run(row.id); }
} finally { await session?.logout().catch(() => {}); store.close(); }
