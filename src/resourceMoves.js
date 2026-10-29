import { randomUUID } from 'node:crypto';
import { validateImport } from './managedImports.js';
import { config } from './config.js';

const retarget = (value, source, target) => {
  if (typeof value === 'string') return value.startsWith(source) ? target + value.slice(source.length) : value;
  if (Array.isArray(value)) return value.map(v => retarget(v, source, target));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k,v]) => [k,retarget(v,source,target)]));
  return value;
};
const overlap = (a, b) => a.startsWith(b) || b.startsWith(a);
export const MOVE_BUSY = 'Folder rename is in progress. Resume it in Data Manager.';
export function validateMove(webId, source, target, namespace = config.connectionNamespace) {
  const owner = new URL(webId), a = new URL(source), b = new URL(target);
  const root = owner.origin + owner.pathname.split('/profile/')[0] + '/';
  if (a.href !== source || b.href !== target || !owner.pathname.includes('/profile/') || ![a, b].every(u => u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash && u.href.startsWith(root) && u.href !== root && u.pathname.endsWith('/') && !/%(?:2f|5c|2e)|\\/i.test(u.pathname)) || new URL('..', a).href !== new URL('..', b).href || a.href === b.href) throw Error('Invalid folder rename.');
  if ([a, b].some(u => /^(?:profile|catalog|settings|inbox|credentials|\.well-known)(?:\/|$)/.test(u.href.slice(root.length)) || ['connections/', 'connections/test/'].includes(u.href.slice(root.length)))) throw Error('Application system folders cannot be renamed.');
  // Test and Prod share Pods. The preview must never relocate production data.
  if (namespace && ![a, b].every(u => u.href.startsWith(root + 'connections/' + namespace + '/'))) throw Error('On Test, rename folders inside connections/test/ only.');
  return { source: a.href, target: b.href, root };
}

// Persistent gates intentionally have no automatic expiry. Releasing one after
// a browser crash could restart an importer at a half-moved destination.
export class ResourceMoves {
  constructor({ imports, scheduler, streams }) {
    Object.assign(this, { imports, scheduler, streams });
    this.db = imports.store.db;
    this.db.exec(`CREATE TABLE IF NOT EXISTS resource_moves (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, source TEXT NOT NULL, target TEXT NOT NULL,
      phase TEXT NOT NULL, backup TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE UNIQUE INDEX IF NOT EXISTS resource_moves_active ON resource_moves(owner) WHERE phase NOT IN ('done','cancelled');`);
  }
  active(owner) { return this.db.prepare("SELECT id,source,target,phase FROM resource_moves WHERE owner=? AND phase NOT IN ('done','cancelled')").get(owner); }
  blocked(owner) { return Boolean(this.active(owner)); }
  row(owner, id) {
    const row = this.db.prepare('SELECT * FROM resource_moves WHERE id=? AND owner=?').get(id, owner);
    if (!row) throw Error('Folder rename was not found.');
    return row;
  }
  async begin(owner, source, target, id = randomUUID()) {
    validateMove(owner, source, target);
    if (!/^[a-zA-Z0-9-]{16,80}$/.test(id)) throw Error('Invalid folder rename.');
    const existing = this.active(owner);
    if (existing && (existing.id !== id || existing.source !== source || existing.target !== target)) throw Error(MOVE_BUSY);
    if (!existing) {
      const prior = this.db.prepare('SELECT * FROM resource_moves WHERE id=?').get(id);
      if (prior?.owner === owner && prior.source === source && prior.target === target && prior.phase === 'done') return { id, source, target, phase: 'done' };
      if (prior) throw Error('Folder rename identifier has already been used.');
      // No await between checking in-flight writes and taking the gate.
      if (this.scheduler.inFlight.has(owner) || this.imports.store.all().some(r => r.ownerWebId === owner && r.leaseUntil > Date.now()) || this.streams.locks.has(owner) || [...(this.imports.editor?.previews?.values() || [])].some(p => p.row?.ownerWebId === owner || p.actor === owner)) throw Error('A connection is running. Wait for it to finish and try again.');
      const rows = this.db.prepare('SELECT id,definition FROM imports').all().filter(r => JSON.parse(r.definition).ownerWebId === owner);
      // An import rooted above the source owns its relative filenames. Moving
      // only part of its output would recreate that part on the next run.
      if (rows.some(r => { const base = JSON.parse(r.definition).targetBase; return source.startsWith(base) && source !== base; })) throw Error('Rename the complete import target folder, not one of its subfolders.');
      for (const r of rows) {
        const row = JSON.parse(r.definition);
        if (row.targetBase.startsWith(source)) validateImport({ ...row, targetBase: target + row.targetBase.slice(source.length) });
        else if (overlap(row.targetBase, target)) throw Error('The target overlaps another import.');
      }
      this.db.prepare('INSERT INTO resource_moves VALUES (?,?,?,?,?,?,?)').run(id, owner, source, target, 'prepared', JSON.stringify(rows), new Date().toISOString());
    }
    // Flush stream segments before the browser snapshots any Pod resource.
    try {
      await this.streams.stopParticipant(owner);
      if (this.streams.store.list(owner).some(row => this.streams.store.pending(row.key).length || this.streams.store.buffer(row.key).count)) throw Error('A connection is running. Wait for it to finish and try again.');
    } catch (error) {
      // A newly acquired gate has not yet authorized any browser-side copy.
      // Release it so a stream can retry its pending upload at the old path.
      if (!existing) this.cancel(owner, id);
      throw error;
    }
    const row = this.row(owner, id);
    return { id, source, target, phase: row.phase, importCount: JSON.parse(row.backup).filter(r => JSON.parse(r.definition).targetBase.startsWith(source)).length };
  }
  commit(owner, id) {
    this.db.transaction(() => {
      const row = this.row(owner, id);
      if (['committed','done'].includes(row.phase)) return;
      if (row.phase !== 'prepared') throw Error('Invalid folder rename state.');
      for (const old of JSON.parse(row.backup)) {
        const current = this.db.prepare('SELECT definition FROM imports WHERE id=?').get(old.id);
        if (!current || current.definition !== old.definition) throw Error('Import settings changed. Folder rename remains paused.');
        const definition = JSON.parse(old.definition);
        definition.targetBase = retarget(definition.targetBase, row.source, row.target);
        if (definition.source) definition.source = retarget(definition.source, row.source, row.target);
        if (JSON.stringify(definition) === old.definition) continue;
        validateImport(definition);
        this.db.prepare('UPDATE imports SET definition=? WHERE id=?').run(JSON.stringify(definition), old.id);
      }
      this.db.prepare("UPDATE resource_moves SET phase='committed' WHERE id=?").run(id);
    })();
    return { ok: true, phase: 'committed' };
  }
  finish(owner, id) {
    const row = this.row(owner, id);
    if (!['committed', 'done'].includes(row.phase)) throw Error('Folder rename has not been committed.');
    this.db.prepare("UPDATE resource_moves SET phase='done' WHERE id=?").run(id);
    if (row.phase !== 'done') this.onFinish?.();
    return { ok: true };
  }
  cancel(owner, id) {
    const row = this.db.prepare('SELECT * FROM resource_moves WHERE id=? AND owner=?').get(id, owner);
    if (!row || row.phase === 'cancelled') return { ok: true };
    if (row.phase !== 'prepared') throw Error('Committed folder rename cannot be cancelled.');
    this.db.prepare("UPDATE resource_moves SET phase='cancelled' WHERE id=?").run(id);
    return { ok: true };
  }
}
export function registerResourceMoveRoutes(app, moves) {
  app.get('/participants/relocations', (req, res) => res.set('Cache-Control','no-store').json({ active: moves.active(req.authenticatedWebId) || null, namespace: config.connectionNamespace || '' }));
  app.post('/participants/relocations', async (req, res) => {
    res.set('Cache-Control','no-store');
    const { action, id, source, target } = req.body || {}, owner = req.authenticatedWebId;
    try {
      if (action === 'begin') return res.json(await moves.begin(owner, source, target, id));
      if (action === 'commit') return res.json(moves.commit(owner, id));
      if (action === 'finish') return res.json(moves.finish(owner, id));
      if (action === 'cancel') return res.json(moves.cancel(owner, id));
      return res.status(400).json({ error: 'Invalid folder rename action.' });
    } catch (error) {
      const safe = /^(Folder rename|Invalid folder rename|Application system folders|On Test,|A connection is running|Rename the complete import|The target overlaps|Import settings changed|Committed folder rename)/.test(error.message);
      return res.status(409).json({ error: safe ? error.message : 'Folder rename coordination failed.' });
    }
  });
}
