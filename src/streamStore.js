import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { encryptForDatabase, decryptFromDatabase } from './secrets.js';
import { config } from './config.js';
export const streamKey = (webId, id) => createHash('sha256').update(JSON.stringify([webId, id])).digest('hex');
// A separate encrypted outbox leaves participants and existing sync histories
// untouched. Complete received frames survive a worker restart before Pod upload.
export class StreamStore {
  constructor(file = path.join(path.dirname(config.dbPath), 'connection-streams.sqlite'), secret = config.dbSecret) {
    this.secret = secret;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), {
      recursive: true
    });
    this.db = new Database(file);
    if (file !== ':memory:') fs.chmodSync(file, 0o600);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('secure_delete = ON');
    this.db.exec(`CREATE TABLE IF NOT EXISTS stream_sessions(key TEXT PRIMARY KEY,web_id TEXT NOT NULL,connection_id TEXT NOT NULL,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS stream_frames(seq INTEGER PRIMARY KEY AUTOINCREMENT,key TEXT NOT NULL,payload TEXT NOT NULL,bytes INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS stream_frames_key ON stream_frames(key,seq);
      CREATE TABLE IF NOT EXISTS stream_outbox(id TEXT PRIMARY KEY,key TEXT NOT NULL,payload TEXT NOT NULL,bytes INTEGER NOT NULL,created_at TEXT NOT NULL);`);
  }
  encode(value) {
    if (this.secret.length < 32) throw new Error('Stream encryption is unavailable.');
    return encryptForDatabase(JSON.stringify(value), this.secret);
  }
  decode(value) {
    return JSON.parse(decryptFromDatabase(value, this.secret));
  }
  get(key) {
    const row = this.db.prepare('SELECT * FROM stream_sessions WHERE key=?').get(key);
    return row ? {
      key,
      webId: row.web_id,
      id: row.connection_id,
      ...this.decode(row.value)
    } : null;
  }
  set(key, patch) {
    const old = this.get(key) || {};
    const value = {
      ...old,
      ...patch,
      updatedAt: new Date().toISOString()
    };
    this.db.prepare('INSERT INTO stream_sessions VALUES(?,?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value.webId, value.id, this.encode(value));
    return value;
  }
  list(webId) {
    return this.db.prepare('SELECT key FROM stream_sessions WHERE web_id=?').all(webId).map(row => this.get(row.key));
  }
  buffer(key) {
    return this.db.prepare('SELECT COALESCE(SUM(bytes),0) AS bytes,COUNT(*) AS count FROM stream_frames WHERE key=?').get(key);
  }
  append(key, frame, receivedAt = new Date().toISOString()) {
    const total = this.db.prepare('SELECT (SELECT COALESCE(SUM(bytes),0) FROM stream_frames)+(SELECT COALESCE(SUM(bytes),0) FROM stream_outbox) AS bytes').get().bytes;
    if (total + frame.raw.length > 64 * 1024 * 1024) throw new Error('Stream pending storage is full. Collection is suspended.');
    const {
      raw,
      preview,
      ...metadata
    } = frame;
    void preview;
    this.db.prepare('INSERT INTO stream_frames(key,payload,bytes) VALUES(?,?,?)').run(key, this.encode({
      ...metadata,
      receivedAt,
      raw: raw.toString('base64')
    }), raw.length);
  }
  rotate(key, reason = 'interval') {
    return this.db.transaction(() => {
      const rows = this.db.prepare('SELECT * FROM stream_frames WHERE key=? ORDER BY seq').all(key);
      if (!rows.length) return null;
      const session = this.get(key),
        frames = rows.map(row => this.decode(row.payload));
      const raw = Buffer.concat(frames.map(frame => Buffer.from(frame.raw, 'base64')));
      const preceding = this.pending(key).filter(segment => segment.sourceKey === session.sourceKey).at(-1);
      let lastEventId = preceding?.lastEventId ?? session.lastEventId ?? '';
      for (const frame of frames) if (Object.hasOwn(frame, 'lastEventId')) lastEventId = frame.lastEventId;
      const segment = {
        id: randomUUID(),
        key,
        indexUrl: session.indexUrl,
        contentType: session.contentType || 'application/octet-stream',
        format: session.format,
        sourceKey: session.sourceKey,
        raw: raw.toString('base64'),
        bytes: raw.length,
        events: frames.reduce((sum, frame) => sum + (frame.events || 0), 0),
        start: frames[0].receivedAt,
        end: frames.at(-1).receivedAt,
        lastEventId,
        reason
      };
      this.db.prepare('INSERT INTO stream_outbox VALUES(?,?,?,?,?)').run(segment.id, key, this.encode(segment), raw.length, segment.start);
      this.db.prepare('DELETE FROM stream_frames WHERE key=?').run(key);
      return segment;
    })();
  }
  pending(key) {
    return this.db.prepare('SELECT payload FROM stream_outbox WHERE key=? ORDER BY created_at,rowid').all(key).map(row => this.decode(row.payload));
  }
  ack(segment) {
    this.db.transaction(() => {
      const current = this.get(segment.key);
      this.set(segment.key, {
        ...(current.sourceKey === segment.sourceKey ? {
          lastEventId: segment.lastEventId
        } : {}),
        lastSavedAt: segment.end,
        lastSegmentId: segment.id
      });
      this.db.prepare('DELETE FROM stream_outbox WHERE id=?').run(segment.id);
    })();
  }
  publicStatus(webId) {
    return this.list(webId).map(s => ({
      id: s.id,
      status: s.status || 'stopped',
      format: s.format,
      intervalSeconds: s.intervalSeconds,
      lastReceivedAt: s.lastReceivedAt || '',
      lastSavedAt: s.lastSavedAt || '',
      lastError: s.lastError || '',
      possibleGap: Boolean(s.possibleGap),
      receivedBytes: s.receivedBytes || 0,
      receivedEvents: s.receivedEvents || 0,
      pendingBytes: this.buffer(s.key).bytes + this.db.prepare('SELECT COALESCE(SUM(bytes),0) AS bytes FROM stream_outbox WHERE key=?').get(s.key).bytes
    }));
  }
}
