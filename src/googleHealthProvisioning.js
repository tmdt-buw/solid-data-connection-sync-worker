// User-authorised, owner-scoped provisioning. No URL, Pod credentials or
// service credentials can be selected by a browser request.
import { createHash } from 'node:crypto';
import { config } from './config.js';
import { GOOGLE_HEALTH_MANAGED_ENABLED } from './importRunner.js';
import { googleHealthTarget } from './googleHealthImport.js';
import { validateImport, nextRun } from './managedImports.js';

export function googleHealthImportId(ownerWebId) {
  if (typeof ownerWebId !== 'string') throw Error('Invalid Google Health owner.');
  googleHealthTarget(ownerWebId);
  return `google-health-${createHash('sha256').update(ownerWebId).digest('hex').slice(0, 32)}`;
}

function serviceConfigured() {
  return Boolean(config.workerWebId && config.workerOidcIssuer && config.workerClientId && config.workerClientSecret);
}

export function provisionGoogleHealthImport({ imports, ownerWebId }) {
  if (!GOOGLE_HEALTH_MANAGED_ENABLED || !imports?.authorizationStore?.read(ownerWebId))
    throw Error('Connect Google before setting up health synchronization.');
  if (!imports.googleClientSecret || !serviceConfigured())
    throw Error('Google Health or Worker service is not configured.');
  const targetBase = googleHealthTarget(ownerWebId);
  const id = googleHealthImportId(ownerWebId);
  const existing = imports.store.get(id);
  if (existing) {
    if (existing.provider !== 'personal-google-health' || existing.ownerWebId !== ownerWebId || existing.targetBase !== targetBase || existing.credentialSource !== 'worker-service')
      throw Error('An incompatible health import already exists.');
    return { id, created: false, enabled: existing.enabled === true, activated: existing.activated === true };
  }
  const schedule = { kind: 'interval', seconds: 600 };
  const row = validateImport({
    id, ownerWebId, provider: 'personal-google-health', targetBase,
    source: {}, operators: [], schedule, credentialSource: 'worker-service',
    name: 'Personal Google Health', activated: true, enabled: false,
  });
  // Do not persist service account secrets in a per-user database record.
  // The database has an id UNIQUE constraint: simultaneous requests can
  // at most create one import for the same authenticated WebID.
  imports.store.db.prepare('INSERT OR IGNORE INTO imports(id,definition,status) VALUES(?,?,?)').run(
    id, JSON.stringify(row), JSON.stringify({ status: 'paused', nextRunAt: nextRun(schedule, new Date()) })
  );
  const saved = imports.store.get(id);
  if (!saved || saved.ownerWebId !== ownerWebId || saved.provider !== 'personal-google-health' || saved.credentialSource !== 'worker-service' || saved.targetBase !== targetBase)
    throw Error('An incompatible health import already exists.');
  return { id, created: true, enabled: saved.enabled === true, activated: saved.activated === true };
}

export function registerGoogleHealthProvisioningRoutes(app, imports) {
  app.post('/participants/google-health/provision', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.authenticatedWebId || req.body?.webId !== req.authenticatedWebId)
      return res.status(401).json({ error: 'Verified Solid login required.' });
    if (!req.body || Object.keys(req.body).some(key => key !== 'webId'))
      return res.status(400).json({ error: 'Only the authenticated WebID is accepted.' });
    try {
      return res.json(provisionGoogleHealthImport({ imports, ownerWebId: req.authenticatedWebId }));
    } catch {
      // Do not expose service or Google credentials in error responses.
      return res.status(400).json({ error: 'Health import could not be provisioned; check Google connection and Worker configuration.' });
    }
  });
}
