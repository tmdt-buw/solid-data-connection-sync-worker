import { OBSERVATION_ERRORS } from './observationCore.js';
import { AQ_MESH_ERRORS } from './aqMeshImport.js';
import { GZIP_ERRORS, decodeHistory } from './importGzip.js';
import { randomUUID, createHash } from 'node:crypto';
import { Session } from '@inrupt/solid-client-authn-node';
import { config } from './config.js';
import { openConnectionSecret, sealConnectionSecret } from './connectionSecrets.js';
import { validateImport, validateSchedule, nextRun } from './managedImports.js';
import { validateSource, preserveSourcePaths, importTemplates } from './importTemplates.js';
import { prepareImport } from './importRunner.js';
import { targetUrl, boundedRead, mergeHistory } from './importStorage.js';
import { getSolidDataset, getContainedResourceUrlAll } from '@inrupt/solid-client';
const fingerprint = row => createHash('sha256').update(JSON.stringify(row ? Object.fromEntries(Object.entries(row).filter(([k]) => !['state', 'leaseUntil'].includes(k))) : null)).digest('hex');
const secret = row => JSON.parse(openConnectionSecret(row.credentials, row.ownerWebId, 'import-' + row.id));
const normalizedIssuer = value => {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || u.port) throw Error('Unsupported Solid login provider.');
  return u.href.replace(/\/$/, '');
};
export const EDITOR_ERRORS = [...AQ_MESH_ERRORS, ...GZIP_ERRORS, ...OBSERVATION_ERRORS, 'Invalid climate station response.', 'Climate sources are unavailable. Existing data was retained.', 'Import is not accessible.', 'Import is running. Try again after completion.', 'Invalid import settings.', 'Folder rename is in progress. Resume it in Data Manager.', 'Invalid import schedule.', 'Invalid source settings.', 'Select between 1 and 25 counters.', 'Invalid or duplicate counter.', 'Source URL must use the supported provider without credentials.', 'Unsupported Solid login provider.', 'Enter the Solid client ID and client secret.', 'Enter the source API key.', 'Import credential owner differs.', 'Existing owner, template and target folder must be preserved.', 'Existing counter filenames must be preserved.', 'Existing output names must be preserved. Create a separate import for a new location.', 'Choose a separate target folder for this import.', 'Target folder must be empty for a new import.', 'Pod access must allow reading and writing.', 'Preview expired. Test the import again.', 'Import changed since the preview. Open it again.', 'A preview is already running. Please wait.', 'Too many previews. Please try again shortly.', 'Import target is outside its Pod namespace.', 'Invalid import owner.', 'Invalid import target.', 'Invalid import name.', 'Invalid import action.', 'Preview failed. Check the source, credentials and Pod access.'];
function safeError(error) {
  return EDITOR_ERRORS.includes(error?.message) || /^Source returned HTTP \d+\.$/.test(error?.message || '') ? error.message : 'Preview failed. Check the source, credentials and Pod access.';
}
function canWrite(response) {
  // https://solidproject.org/TR/wac#access-privileges
  const modes = [...(response.headers.get('wac-allow') || '').matchAll(/(?:^|,)\s*(user|public)\s*=\s*"([^"]*)"/gi)].flatMap(m => m[2].trim().split(/\s+/));
  return modes.includes('read') && modes.includes('write');
}
function readableSample(value, secrets, depth = 0) {
  if (depth > 5) return '…';
  if (Array.isArray(value)) return value.slice(0, 3).map(v => readableSample(v, secrets, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 16).map(([key, v]) => [key, /token|secret|password|authorization|cookie|credential|api[-_]?key/i.test(key) ? '[redacted]' : readableSample(v, secrets, depth + 1)]));
  if (typeof value === 'string') {
    for (const s of secrets.filter(Boolean)) value = value.replaceAll(s, '[redacted]');
    return value.slice(0, 240);
  }
  return value;
}
export class ImportEditor {
  constructor(imports, {
    sessionFactory = () => new Session(),
    prepare = prepareImport,
    now = Date.now
  } = {}) {
    this.imports = imports;
    this.store = imports.store;
    this.sessionFactory = sessionFactory;
    this.prepare = prepare;
    this.now = now;
    this.previews = new Map();
  }
  authorize(row, actor, admin) {
    if (!this.store.allowed(row, actor) || row.ownerWebId !== actor && !admin) throw Error('Import is not accessible.');
  }
  issuers() {
    const values = [config.workerOidcIssuer, ...(process.env.WORKER_IMPORT_ALLOWED_ISSUERS || '').split(',')];
    for (const row of this.store.all()) {
      try {
        values.push(secret(row).issuer);
      } catch {/* Invalid old credentials cannot authorize a new provider. */}
    }
    return [...new Set(values.filter(Boolean).map(normalizedIssuer))];
  }
  metadata(actor, admin) {
    return {
      templates: importTemplates(),
      namespace: config.connectionNamespace || '',
      issuers: this.issuers(),
      canChooseOwner: admin === true
    };
  }
  candidate(id, input, actor, admin) {
    if (!input || typeof input !== 'object' || Object.keys(input).some(k => !['name', 'provider', 'ownerWebId', 'targetBase', 'source', 'credentials', 'credentialImportId', 'schedule', 'enabled'].includes(k))) throw Error('Invalid import settings.');
    const old = id ? this.store.get(id) : null;
    if (this.imports.resourceMoves?.blocked(old?.ownerWebId || input.ownerWebId)) throw Error('Folder rename is in progress. Resume it in Data Manager.');
    if (id) this.authorize(old, actor, admin);
    if (old?.leaseUntil > this.now()) throw Error('Import is running. Try again after completion.');
    if (input.provider === 'personal-google-health') throw Error('Google Health import creation requires dedicated authorization.');
    const row = {
      id: old?.id || 'import-' + randomUUID(),
      provider: input.provider,
      ownerWebId: input.ownerWebId,
      targetBase: input.targetBase,
      operators: old?.operators || [],
      enabled: input.enabled,
      activated: true,
      schedule: validateSchedule(input.schedule),
      source: validateSource(input.provider, input.source),
      name: input.name?.trim().replaceAll('\u00b7', '-')
    };
    if (typeof row.name !== 'string' || !row.name || row.name.length > 100 || /[\x00-\x1f\x7f]/.test(row.name)) throw Error('Invalid import name.');
    if (typeof row.enabled !== 'boolean') throw Error('Invalid import settings.');
    if (old && ['provider', 'ownerWebId', 'targetBase'].some(k => row[k] !== old[k])) throw Error('Existing owner, template and target folder must be preserved.');
    if (old) preserveSourcePaths(row.provider, old.source, row.source);
    if (row.ownerWebId !== actor && !admin) throw Error('Import is not accessible.');
    if (!old && row.ownerWebId !== actor) row.operators = [actor];
    validateImport(row);
    const destination = new URL(row.targetBase),
      owner = new URL(row.ownerWebId);
    if (/%|\\/.test(destination.pathname) || /\/(?:\.|[^/]*\.acl|[^/]*\.meta)(?:\/|$)/.test(destination.pathname)) throw Error('Invalid import target.');
    if (!old) this.assertSeparateTarget(row);
    let reference = old;
    if (input.credentialImportId) {
      reference = this.store.get(input.credentialImportId);
      this.authorize(reference, actor, admin);
      if (reference.ownerWebId !== row.ownerWebId) throw Error('Import credential owner differs.');
    }
    const provided = input.credentials || {};
    if (typeof provided !== 'object' || Object.keys(provided).some(k => !['issuer', 'clientId', 'clientSecret', 'sourceSecret'].includes(k)) || Object.values(provided).some(v => typeof v !== 'string' || v.length > 16384)) throw Error('Invalid import settings.');
    const credentials = reference ? secret(reference) : {};
    if (reference && reference.provider !== row.provider) credentials.sourceSecret = '';
    for (const [k, v] of Object.entries(provided)) if (v) credentials[k] = v;
    if (!credentials.clientId || !credentials.clientSecret) throw Error('Enter the Solid client ID and client secret.');
    credentials.issuer = normalizedIssuer(credentials.issuer);
    if (!this.issuers().includes(credentials.issuer) || !this.issuers().some(i => new URL(i).origin === owner.origin)) throw Error('Unsupported Solid login provider.');
    if (['bicycle', 'wuppertal-climate'].includes(row.provider) && !credentials.sourceSecret) throw Error('Enter the source API key.');
    row.credentials = sealConnectionSecret(JSON.stringify(credentials), row.ownerWebId, 'import-' + row.id);
    return {
      row,
      original: fingerprint(old),
      referenceId: input.credentialImportId || null
    };
  }
  assertSeparateTarget(row) {
    const owner = new URL(row.ownerWebId),
      root = owner.origin + owner.pathname.slice(0, owner.pathname.indexOf('/profile/')) + '/';
    const scope = config.connectionNamespace ? root + 'connections/' + config.connectionNamespace + '/' : root;
    if (row.targetBase === scope || this.store.all().some(other => other.id !== row.id && (row.targetBase.startsWith(other.targetBase) || other.targetBase.startsWith(row.targetBase)))) throw Error('Choose a separate target folder for this import.');
  }
  begin(id, input, actor, admin) {
    for (const [key, value] of this.previews) if (value.expires < this.now()) {
      value.controller.abort();
      this.previews.delete(key);
    }
    if ([...this.previews.values()].some(p => p.actor === actor && p.status === 'running')) throw Error('A preview is already running. Please wait.');
    if (this.previews.size >= 40 || [...this.previews.values()].filter(p => p.status === 'running').length >= 2) throw Error('Too many previews. Please try again shortly.');
    const candidate = this.candidate(id, input, actor, admin);
    for (const [key, p] of this.previews) if (p.actor === actor) this.previews.delete(key);
    const preview = {
      ...candidate,
      actor,
      editing: Boolean(id),
      admin: Boolean(admin),
      id: randomUUID(),
      status: 'running',
      expires: this.now() + 10 * 60 * 1000,
      controller: new AbortController()
    };
    this.previews.set(preview.id, preview);
    preview.task = this.inspect(preview).then(result => {
      preview.result = result;
      preview.status = 'success';
    }).catch(error => {
      preview.error = safeError(error);
      preview.status = 'failed';
    });
    return this.read(preview.id, actor, admin);
  }
  read(id, actor, admin) {
    const p = this.previews.get(id);
    if (!p || p.actor !== actor || p.expires < this.now()) throw Error('Preview expired. Test the import again.');
    if (p.row.ownerWebId !== actor && !admin) throw Error('Import is not accessible.');
    return {
      id: p.id,
      status: p.status,
      expiresAt: new Date(p.expires).toISOString(),
      ...(p.result ? {
        result: p.result
      } : {}),
      ...(p.error ? {
        error: p.error
      } : {})
    };
  }
  async inspect(preview) {
    const {
        row
      } = preview,
      credentials = secret(row),
      session = this.sessionFactory();
    const timer = setTimeout(() => preview.controller.abort(), 120000);
    try {
      await session.login({
        oidcIssuer: credentials.issuer,
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret
      });
      if (session.info.webId !== row.ownerWebId) throw Error('Import credential owner differs.');
      const fetcher = (url, init = {}) => {
        if (!url.startsWith(new URL(row.ownerWebId).origin + '/')) throw Error('Invalid import target.');
        return session.fetch(url, {
          ...init,
          redirect: 'error',
          signal: AbortSignal.any([preview.controller.signal, AbortSignal.timeout(20000)])
        });
      };
      let location = row.targetBase,
        root = new URL(row.ownerWebId).origin + new URL(row.ownerWebId).pathname.split('/profile/')[0] + '/';
      while (true) {
        const response = await fetcher(location, {
          method: 'HEAD'
        });
        if (response.ok) {
          if (!canWrite(response)) throw Error('Pod access must allow reading and writing.');
          if (!preview.editing && location === row.targetBase && getContainedResourceUrlAll(await getSolidDataset(location, {
            fetch: fetcher
          })).length) throw Error('Target folder must be empty for a new import.');
          break;
        }
        if (response.status !== 404 || location === root) throw Error('Pod access must allow reading and writing.');
        location = new URL('../', location).href;
        if (!location.startsWith(root)) throw Error('Invalid import target.');
      }
      const operations = await this.prepare(row.provider, {
        source: row.source,
        podFetch: fetcher, targetBase: row.targetBase, preview: true,
        sourceSecret: credentials.sourceSecret || '',
        signal: preview.controller.signal
      });
      const resources = [];
      for (const operation of operations) {
        const url = targetUrl(row.targetBase, operation.path),
          response = await fetcher(url);
        if (!response.ok && response.status !== 404) throw Error('Pod access must allow reading and writing.');
        if (!preview.editing && response.ok) throw Error('Target folder must be empty for a new import.');
        let previous = null;
        if (response.ok) {
          if (!canWrite(response)) throw Error('Pod access must allow reading and writing.');
          previous = await boundedRead(response);
        }
        if (operation.compression === 'gzip') {
          const packed = await fetcher(url + '.gz', { headers: { Accept: 'application/gzip, application/x-gzip, application/octet-stream' } });
          if (packed.ok) await decodeHistory(await boundedRead(packed));
          else if (packed.status !== 404) throw Error('Pod access must allow reading and writing.');
        }
        let sample, added = operation.addedRecords, records;
        if (operation.op === 'append') {
          const merged = mergeHistory(previous ? JSON.parse(previous) : [], operation.rows, operation.timestampFields, operation.keyFields, { allowHistorical: operation.allowHistorical === true });
          added = merged.added;
          records = operation.rows.length;
          sample = operation.rows.slice(0, 2);
        } else if (/json/i.test(operation.type || '')) {
          sample = JSON.parse(operation.data);
          if (Array.isArray(sample)) records = sample.length;
        } else sample = Buffer.from(operation.data).subarray(0, 400).toString('utf8');
        const entry = {
          path: operation.path,
          url,
          type: operation.type || 'application/json',
          mode: operation.op === 'append' ? 'append' : operation.mode,
          exists: response.ok,
          ...(operation.compression === 'gzip' ? { compression: 'gzip', compressedUrl: url + '.gz', compressedPath: operation.path + '.gz' } : {}),
          ...(records === undefined ? {} : {
            records
          }),
          ...(added === undefined ? {} : {
            added
          })
        };
        if (resources.length < 3) entry.sample = readableSample(sample, [credentials.clientId, credentials.clientSecret, credentials.sourceSecret]);
        resources.push(entry);
      }
      if (preview.controller.signal.aborted) throw Error('Preview failed. Check the source, credentials and Pod access.');
      return {
        files: resources.length,
        resources,
        podAccessVerified: true,
        sourceVerified: true,
        readOnly: true
      };
    } finally {
      clearTimeout(timer);
      await session.logout().catch(() => {});
    }
  }
  save(id, actor, admin) {
    if (this.imports.resourceMoves?.blocked(actor)) throw Error('Folder rename is in progress. Resume it in Data Manager.');
    const result = this.read(id, actor, admin),
      p = this.previews.get(id);
    if (this.imports.resourceMoves?.blocked(p.row.ownerWebId)) throw Error('Folder rename is in progress. Resume it in Data Manager.');
    if (result.status !== 'success') throw Error('Preview expired. Test the import again.');
    const save = this.store.db.transaction(() => {
      const old = this.store.get(p.row.id);
      if (p.editing) this.authorize(old, actor, admin);
      if (p.referenceId) this.authorize(this.store.get(p.referenceId), actor, admin);
      if (fingerprint(old) !== p.original) throw Error('Import changed since the preview. Open it again.');
      if (old?.leaseUntil > this.now()) throw Error('Import is running. Try again after completion.');
      if (!p.editing) this.assertSeparateTarget(p.row);
      const state = {
        ...(old?.state || {
          status: 'paused'
        }),
        lastPreviewAt: new Date(this.now()).toISOString(),
        nextRunAt: nextRun(p.row.schedule, new Date(this.now()))
      };
      if (old) this.store.db.prepare('UPDATE imports SET definition=?,status=? WHERE id=?').run(JSON.stringify(p.row), JSON.stringify(state), p.row.id);else this.store.db.prepare('INSERT INTO imports(id,definition,status) VALUES(?,?,?)').run(p.row.id, JSON.stringify(p.row), JSON.stringify(state));
    });
    save();
    this.previews.delete(id);
    return p.row.id;
  }
  cancel(id, actor, admin) {
    this.read(id, actor, admin);
    const p = this.previews.get(id);
    p.controller.abort();
  }
  async stop() {
    for (const p of this.previews.values()) p.controller.abort();
    await Promise.allSettled([...this.previews.values()].map(p => p.task));
    this.previews.clear();
  }
}
