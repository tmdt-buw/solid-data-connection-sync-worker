// Owner-only activation of an operator-provisioned Google Health import.
// Does not accept Pod credentials, target URLs or WebIDs from request bodies.
import { GOOGLE_HEALTH_MANAGED_ENABLED } from './importRunner.js';
import { validateImport } from './managedImports.js';

export function activateGoogleHealthImport({ imports, ownerWebId, id }) {
  if (!GOOGLE_HEALTH_MANAGED_ENABLED) throw Error('Google Health imports are disabled.');
  if (typeof ownerWebId !== 'string' || !ownerWebId || typeof id !== 'string' || !/^[a-z0-9-]{1,80}$/.test(id)) throw Error('Invalid Google Health activation.');
  const row = imports.store.get(id);
  if (!row || row.provider !== 'personal-google-health' || row.ownerWebId !== ownerWebId) throw Error('Google Health import is not accessible.');
  validateImport(row);
  if (!imports.authorizationStore?.read(ownerWebId)) throw Error('Google Health account is not connected.');
  if (!imports.googleClientSecret || !row.credentials) throw Error('Google Health activation is not configured.');
  if (row.leaseUntil > Date.now() || imports.running) throw Error('Google Health import is busy.');
  // Use existing store's encrypted-credential provisioning and schedule machinery.
  // No Pod write is performed by activation; the next scheduled run performs it.
  imports.store.db.transaction(() => {
    const current = imports.store.get(id);
    if (!current || current.ownerWebId !== ownerWebId || current.provider !== 'personal-google-health' || current.leaseUntil > Date.now()) throw Error('Google Health import changed.');
    validateImport(current);
    const { state, leaseUntil, ...definition } = current;
    imports.store.db.prepare('UPDATE imports SET definition=? WHERE id=?').run(JSON.stringify({ ...definition, activated: true, enabled: false }), id);
  })();
  return { id, activated: true, enabled: false };
}

export function registerGoogleHealthActivationRoutes(app, imports) {
  app.post('/participants/google-health/activate-import', (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.authenticatedWebId || req.body?.webId !== req.authenticatedWebId) return res.status(401).json({ error: 'Verified Solid login required.' });
    if (!req.body || Object.keys(req.body).some(k => !['webId', 'id'].includes(k))) return res.status(400).json({ error: 'Invalid Google Health activation.' });
    try {
      return res.json(activateGoogleHealthImport({ imports, ownerWebId: req.authenticatedWebId, id: req.body.id }));
    } catch {
      return res.status(400).json({ error: 'Google Health import could not be activated.' });
    }
  });
}
