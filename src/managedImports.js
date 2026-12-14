import { GZIP_ERRORS } from './importGzip.js';
import { AQ_MESH_ERRORS } from './aqMeshImport.js';
import { OBSERVATION_ERRORS } from './observationCore.js';
import Database from 'better-sqlite3';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Session } from '@inrupt/solid-client-authn-node';
import { config } from './config.js';
import { openConnectionSecret, sealConnectionSecret } from './connectionSecrets.js';
import { PROVIDERS, runImport, GOOGLE_HEALTH_MANAGED_ENABLED } from './importRunner.js';
import { validateGoogleHealthTarget } from './googleHealthImport.js';
import { targetUrl } from './importStorage.js';
import { validateSource } from './importTemplates.js';
import { ImportEditor, EDITOR_ERRORS } from './importEditor.js';
export function validateSchedule(schedule) {
  if (schedule?.kind === 'interval' && Number.isInteger(schedule.seconds) && schedule.seconds >= 600 && schedule.seconds <= 604800) return {
    kind: 'interval',
    seconds: schedule.seconds
  };
  if (schedule?.kind === 'daily' && /^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.at || '')) return {
    kind: 'daily',
    at: schedule.at
  };
  throw Error('Invalid import schedule.');
}
export function nextRun(schedule, reference) {
  validateSchedule(schedule);
  const from = new Date(reference);
  if (schedule.kind === 'interval') return new Date(from.getTime() + schedule.seconds * 1000).toISOString();
  const [h, m] = schedule.at.split(':').map(Number),
    next = new Date(from);
  next.setUTCHours(h, m, 0, 0);
  if (next <= from) next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
}
export function validateImport(row, namespace = config.connectionNamespace) {
  if (!/^[a-z0-9-]{1,80}$/.test(row.id) || !Object.hasOwn(PROVIDERS, row.provider)) throw Error('Invalid import definition.');
  const owner = new URL(row.ownerWebId);
  const marker = owner.pathname.indexOf('/profile/');
  if (owner.protocol !== 'https:' || owner.username || owner.password || marker < 0) throw Error('Invalid import owner.');
  const pod = owner.origin + owner.pathname.slice(0, marker) + '/';
  targetUrl(row.targetBase, 'validation.json');
  const root = namespace ? pod + 'connections/' + namespace + '/' : pod;
  if (row.credentialSource && (row.provider !== 'personal-google-health' || row.credentialSource !== 'worker-service')) throw Error('Invalid import credential source.');
  if (row.provider === 'personal-google-health') {
    validateGoogleHealthTarget(row.ownerWebId, row.targetBase, namespace);
    if (!GOOGLE_HEALTH_MANAGED_ENABLED || !Array.isArray(row.operators) || row.operators.length) throw Error('Invalid Google Health import authorization.');
  } else if (!row.targetBase.startsWith(root)) throw Error('Import target is outside its Pod namespace.');
  if (!Array.isArray(row.operators) || row.operators.some(id => typeof id !== 'string' || !id.startsWith('https://'))) throw Error('Invalid import operators.');
  return {
    ...row,
    schedule: validateSchedule(row.schedule)
  };
}
export class ImportStore {
  constructor(filename = path.join(path.dirname(config.dbPath), 'managed-imports.sqlite')) {
    this.db = new Database(filename);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec('CREATE TABLE IF NOT EXISTS imports (id TEXT PRIMARY KEY, definition TEXT NOT NULL, status TEXT NOT NULL, lease_until INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS import_runs(id TEXT PRIMARY KEY, import_id TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL, details TEXT NOT NULL)');
  }
  all() {
    return this.db.prepare('SELECT * FROM imports ORDER BY id').all().map(r => ({
      ...JSON.parse(r.definition),
      state: JSON.parse(r.status),
      leaseUntil: r.lease_until
    }));
  }
  get(id) {
    return this.all().find(r => r.id === id);
  }
  seed(row, credentials) {
    validateImport(row);
    const existing = this.get(row.id);
    if (existing) throw Error('Import already exists.');
    const encrypted = sealConnectionSecret(JSON.stringify(credentials), row.ownerWebId, 'import-' + row.id);
    this.db.prepare('INSERT INTO imports(id,definition,status) VALUES(?,?,?)').run(row.id, JSON.stringify({
      ...row,
      credentials: encrypted
    }), JSON.stringify({
      status: 'paused',
      nextRunAt: row.nextRunAt || nextRun(row.schedule, new Date())
    }));
  }
  allowed(row, webId) {
    return row && (row.ownerWebId === webId || row.operators.includes(webId));
  }
  list(webId) {
    return this.all().filter(r => this.allowed(r, webId)).map(({
      credentials,
      operators,
      ...r
    }) => ({
      ...r,
      name: r.name || PROVIDERS[r.provider]?.name || r.provider,
      source: validateSource(r.provider, r.source),
      group: r.provider === 'personal-google-health' ? 'personal-health' : PROVIDERS[r.provider].group
    }));
  }
  update(id, webId, changes) {
    const row = this.get(id);
    if (this.resourceMoves?.blocked(row?.ownerWebId)) throw Error('Folder rename is in progress. Resume it in Data Manager.');
    if (!this.allowed(row, webId)) throw Error('Import is not accessible.');
    if (row.leaseUntil > Date.now()) throw Error('Import is running. Try again after completion.');
    if (Object.keys(changes).some(k => !['enabled', 'schedule'].includes(k)) || typeof changes.enabled !== 'boolean') throw Error('Invalid import settings.');
    if (changes.enabled && !row.activated) throw Error('Import takeover has not been approved.');
    if (changes.enabled && row.provider === 'personal-google-health') validateImport(row);
    const schedule = validateSchedule(changes.schedule ?? row.schedule);
    const state = {
      ...row.state,
      nextRunAt: nextRun(schedule, new Date())
    };
    const {
      state: _,
      leaseUntil,
      ...definition
    } = row;
    this.db.prepare('UPDATE imports SET definition=?,status=? WHERE id=?').run(JSON.stringify({
      ...definition,
      enabled: changes.enabled,
      schedule
    }), JSON.stringify(state), id);
  }
  claim(id, runId) {
    return this.db.prepare('UPDATE imports SET lease_until=? WHERE id=? AND lease_until<?').run(Date.now() + 30 * 60 * 1000, id, Date.now()).changes === 1;
  }
  state(id, value) {
    this.db.prepare('UPDATE imports SET status=? WHERE id=?').run(JSON.stringify(value), id);
  }
  close() {
    this.db.close();
  }
}
export class ManagedImports {
  constructor({
    store = new ImportStore(),
    runner = runImport,
    sessionFactory = () => new Session(),
    authorizationStore = null,
    googleClientSecret = '',
    googleHealthRunner = null
  } = {}) {
    this.store = store;
    this.runner = runner;
    this.sessionFactory = sessionFactory;
    this.authorizationStore = authorizationStore;
    this.googleClientSecret = googleClientSecret;
    this.googleHealthRunner = googleHealthRunner;
    this.running = null;
    this.timer = null;
    this.stopping = false;
  }
  start() {
    this.timer = setInterval(() => this.tick().catch(() => {}), 15000);
    this.timer.unref();
  }
  async tick() {
    if (this.running || this.stopping) return;
    for (const row of this.store.all()) if (row.enabled && row.activated && (row.provider !== 'personal-google-health' || GOOGLE_HEALTH_MANAGED_ENABLED) && Date.parse(row.state.nextRunAt || 0) <= Date.now()) {
      if (row.leaseUntil > Date.now()) continue;
      const completed = await this.run(row.id, row.ownerWebId, { scheduled: true });
      if (completed) break;
    }
  }
  async run(id, actor, {
    allowPaused = false, scheduled = false
  } = {}) {
    if (this.running || this.stopping) throw Error('Another import is running.');
    const row = this.store.get(id);
    if (this.resourceMoves?.blocked(row?.ownerWebId)) return;
    if (!this.store.allowed(row, actor)) throw Error('Import is not accessible.');
    validateImport(row);
    if (!row.activated || !row.enabled && !allowPaused) throw Error('Import is paused.');
    const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID();
    if (!this.store.claim(id, runId)) {
      if (scheduled) return;
      throw Error('Import is already running.');
    }
    this.controller = new AbortController();
    this.running = this.execute(row, runId).finally(() => {
      this.running = null;
    });
    return this.running;
  }
  async execute(row, runId) {
    const startedAt = new Date().toISOString(),
      previous = row.state;
    this.store.state(row.id, {
      ...previous,
      status: 'running',
      lastAttemptAt: startedAt,
      lastError: ''
    });
    this.store.db.prepare('INSERT INTO import_runs VALUES(?,?,?,?,?,?)').run(runId, row.id, startedAt, null, 'running', '{}');
    let state, session;
    const deadline = setTimeout(() => this.controller.abort(), 20 * 60 * 1000);
    try {
      // Google Health alone may use the configured Worker service identity.
      // All other imports remain strictly bound to their Pod owner's credentials.
      const serviceHealth = row.provider === 'personal-google-health' && row.credentialSource === 'worker-service';
      const credentials = serviceHealth
        ? { issuer: config.workerOidcIssuer, clientId: config.workerClientId, clientSecret: config.workerClientSecret }
        : JSON.parse(openConnectionSecret(row.credentials, row.ownerWebId, 'import-' + row.id));
      if (serviceHealth && (!config.workerWebId || !credentials.issuer || !credentials.clientId || !credentials.clientSecret))
        throw Error('Google Health Worker service is not configured.');
      session = this.sessionFactory();
      await session.login({
        oidcIssuer: credentials.issuer,
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret
      });
      if (serviceHealth ? session.info.webId !== config.workerWebId : session.info.webId !== row.ownerWebId)
        throw Error('Import credential owner differs.');
      const result = await this.runner(row, {
        podFetch: session.fetch.bind(session),
        sourceSecret: credentials.sourceSecret || '',
        backupDir: path.join(path.dirname(config.dbPath), 'import-backups', row.id, runId),
        signal: this.controller.signal,
        authorizationStore: this.authorizationStore,
        googleClientSecret: this.googleClientSecret,
        googleHealthRunner: this.googleHealthRunner
      });
      const finished = new Date().toISOString();
      state = {
        status: 'success',
        lastAttemptAt: startedAt,
        lastSuccessAt: finished,
        nextRunAt: nextRun(row.schedule, finished),
        lastError: '',
        result
      };
    } catch (error) {
      const message = error?.message || '';
      const safe = AQ_MESH_ERRORS.includes(message) || GZIP_ERRORS.includes(message) || OBSERVATION_ERRORS.includes(message) || ['Invalid bicycle import response or checkpoint. Existing data was retained.', 'Invalid climate station response.', 'Climate sources are unavailable. Existing data was retained.'].includes(message) || /^(Source returned HTTP \d+\.|Pod (read|write|container creation) returned HTTP \d+\.|Provider returned no resources\.|Existing history is not a JSON record array\.|Source record has no valid timestamp\.|Pod write verification failed\.|Import credential owner differs\.|Provider preparation failed\.|Pod resource changed concurrently; import stopped\.)$/.test(message);
      state = {
        ...previous,
        status: 'failed',
        lastAttemptAt: startedAt,
        nextRunAt: new Date(Date.now() + 600000).toISOString(),
        lastError: safe ? message : 'Import failed. Check source, credential and Pod access.'
      };
    } finally {
      clearTimeout(deadline);
      // Each import owns a short-lived login. Logout clears the SDK expiry
      // timer so scheduled runs do not accumulate sessions or hang the CLI.
      if (session) await session.logout().catch(() => {});
      this.store.db.prepare('UPDATE imports SET lease_until=0 WHERE id=?').run(row.id);
    }
    this.store.state(row.id, state);
    this.store.db.prepare('UPDATE import_runs SET finished_at=?,status=?,details=? WHERE id=?').run(new Date().toISOString(), state.status, JSON.stringify(state), runId); // Retain the last 100 run reports and seven completed before-image backups.
    this.store.db.prepare('DELETE FROM import_runs WHERE import_id=? AND id NOT IN (SELECT id FROM import_runs WHERE import_id=? ORDER BY started_at DESC LIMIT 100)').run(row.id, row.id);
    const folder = path.join(path.dirname(config.dbPath), 'import-backups', row.id);
    try {
      const names = (await fs.readdir(folder)).filter(n => /^\d{4}-\d{2}-\d{2}T[0-9TZ-]+-[a-f0-9-]{36}$/.test(n)).sort().reverse();
      for (const name of names.slice(7)) await fs.rm(path.join(folder, name), {
        recursive: true
      });
    } catch {/* Retention failure must not misreport verified data as failed. */}
    return state;
  }
  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.editor?.stop();
    this.controller?.abort();
    await this.running?.catch(() => {});
  }
}
export function registerImportRoutes(app, imports) {
  const editor = new ImportEditor(imports);
  imports.editor = editor;
  const visible = req => imports.store.list(req.authenticatedWebId).filter(row => row.ownerWebId === req.authenticatedWebId || req.isProfileAdmin);
  const failure = (res, error) => res.status(400).json({
    error: EDITOR_ERRORS.includes(error?.message) || ['Import takeover has not been approved.'].includes(error?.message) ? error.message : 'Import settings could not be saved.'
  });
  app.get('/participants/imports', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (req.query.preview) return res.json({
        preview: editor.read(req.query.preview, req.authenticatedWebId, req.isProfileAdmin)
      });
      return res.json({
        imports: visible(req),
        ...editor.metadata(req.authenticatedWebId, req.isProfileAdmin)
      });
    } catch (error) {
      return failure(res, error);
    }
  });
  app.post('/participants/imports', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const {
        id,
        action,
        changes,
        draft,
        previewId
      } = req.body || {},
      actor = req.authenticatedWebId;
    try {
      if (action === 'cancel-preview') {
        editor.cancel(previewId, actor, req.isProfileAdmin);
        return res.json({
          ok: true
        });
      }
      if (action === 'preview') return res.status(202).json({
        ok: true,
        preview: editor.begin(id, draft, actor, req.isProfileAdmin)
      });
      if (action === 'save') {
        const savedId = editor.save(previewId, actor, req.isProfileAdmin);
        return res.json({
          ok: true,
          id: savedId,
          imports: visible(req)
        });
      }
      const row = imports.store.get(id);
      if (!imports.store.allowed(row, actor) || row.ownerWebId !== actor && !req.isProfileAdmin) return res.status(403).json({
        error: 'Import is not accessible.'
      });
      if (action === 'update') {
        imports.store.update(id, actor, changes);
        return res.json({
          ok: true,
          imports: visible(req)
        });
      }
      if (action === 'run') {
        if (imports.resourceMoves?.blocked(row.ownerWebId)) return res.status(409).json({ error: 'Folder rename is in progress. Resume it in Data Manager.' });
        if (!row.activated || !row.enabled || imports.running || row.leaseUntil > Date.now()) return res.status(409).json({
          error: 'Import is paused or another import is running.'
        });
        imports.run(id, actor).catch(() => {});
        return res.status(202).json({
          ok: true
        });
      }
      return res.status(400).json({
        error: 'Invalid import action.'
      });
    } catch (error) {
      return failure(res, error);
    }
  });
}
