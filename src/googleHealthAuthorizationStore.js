// Server-side Google OAuth state and credential storage; no HTTP routes are registered here.
import Database from 'better-sqlite3';
import { createHash, timingSafeEqual } from 'node:crypto';
import { sealConnectionSecret, openConnectionSecret } from './connectionSecrets.js';
import { createGoogleHealthAuthorization, exchangeGoogleHealthCode, refreshGoogleHealthToken, GOOGLE_HEALTH_READ_SCOPES } from './googleHealthOAuth.js';

const STATE_TTL_MS = 10 * 60 * 1000;
const STATE_CONTEXT = 'google-health-pending-v1';
const TOKEN_CONTEXT = 'google-health-tokens-v1';
const keyOf = state => createHash('sha256').update(state).digest('hex');

export class GoogleHealthAuthorizationStore {
  constructor(filename) {
    if (typeof filename !== 'string' || !filename) throw new Error('OAuth database filename required.');
    this.db = new Database(filename);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS google_health_oauth_pending (
        state_hash TEXT PRIMARY KEY, owner_web_id TEXT NOT NULL,
        pending_secret TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS google_health_oauth_attempts (
        state_hash TEXT PRIMARY KEY, owner_web_id TEXT NOT NULL,
        outcome TEXT NOT NULL, expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS google_health_oauth_tokens (
        owner_web_id TEXT PRIMARY KEY, encrypted_tokens TEXT NOT NULL
      );
    `);
  }

  begin({ ownerWebId, clientId, redirectUri, browserNonceHash, now = Date.now() }) {
    if (typeof ownerWebId !== 'string' || !/^https:\/\//.test(ownerWebId)) throw new Error('Invalid OAuth owner.');
    const { authorizationUrl, state, verifier } = createGoogleHealthAuthorization({
      clientId, redirectUri, scopes: GOOGLE_HEALTH_READ_SCOPES,
    });
    const payload = { verifier, clientId, redirectUri, ...(browserNonceHash ? { browserNonceHash } : {}) };
    const encrypted = sealConnectionSecret(JSON.stringify(payload), ownerWebId, STATE_CONTEXT);
    const attemptId = keyOf(state);
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM google_health_oauth_pending WHERE expires_at < ?').run(now);
      this.db.prepare('DELETE FROM google_health_oauth_attempts WHERE expires_at < ?').run(now);
      this.db.prepare('INSERT INTO google_health_oauth_pending VALUES (?,?,?,?)').run(attemptId, ownerWebId, encrypted, now + STATE_TTL_MS);
      this.db.prepare('INSERT INTO google_health_oauth_attempts VALUES (?,?,?,?)').run(attemptId, ownerWebId, 'pending', now + STATE_TTL_MS);
    })();
    return { authorizationUrl, state, attemptId }; // Never return the PKCE verifier to a browser.
  }

  async complete({ state, code, expectedOwnerWebId, clientSecret, fetcher = fetch, now = Date.now() }) {
    if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(state) || typeof code !== 'string' || !code || code.length > 4096) throw new Error('Invalid Google OAuth callback.');
    // Consume state before network I/O to prevent replay, even after token exchange fails.
    const record = this.db.transaction(() => {
      const row = this.db.prepare('SELECT * FROM google_health_oauth_pending WHERE state_hash=?').get(keyOf(state));
      if (row) this.db.prepare('DELETE FROM google_health_oauth_pending WHERE state_hash=?').run(keyOf(state));
      return row;
    })();
    if (!record || record.expires_at <= now) throw new Error('Google OAuth state expired or already used.');
    if (typeof expectedOwnerWebId !== 'string' || record.owner_web_id !== expectedOwnerWebId) throw new Error('Google OAuth callback owner mismatch.');
    const pending = JSON.parse(openConnectionSecret(record.pending_secret, record.owner_web_id, STATE_CONTEXT));
    const startedAt = performance.now();
    const response = await exchangeGoogleHealthCode({ code, verifier: pending.verifier, clientId: pending.clientId, clientSecret, redirectUri: pending.redirectUri, fetcher });
    if (response.scope && !GOOGLE_HEALTH_READ_SCOPES.every(scope => response.scope.split(' ').includes(scope))) {
      throw new Error('Google Health permissions were not granted.');
    }
    const refreshToken = response.refresh_token;
    if (typeof refreshToken !== 'string' || !refreshToken) throw new Error('Google OAuth did not provide a refresh token.');
    const tokens = {
      scopes: GOOGLE_HEALTH_READ_SCOPES, clientId: pending.clientId, accessToken: response.access_token,
      refreshToken, expiresAt: now + response.expires_in * 1000,
    };
    this.db.transaction(() => {
      const completedAt = now + (performance.now() - startedAt);
      const updated = this.db.prepare("UPDATE google_health_oauth_attempts SET outcome='connected', expires_at=? WHERE state_hash=? AND owner_web_id=? AND outcome='pending' AND expires_at>?")
        .run(completedAt + STATE_TTL_MS, keyOf(state), record.owner_web_id, completedAt);
      if (updated.changes !== 1) throw Error('Google authorization was cancelled or expired.');
      this.save(record.owner_web_id, tokens);
    })();
    return { ownerWebId: record.owner_web_id, connected: true }; // no tokens in callback response
  }

  boundPending({ state, browserNonceHash, now = Date.now() }) {
    if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(state) ||
        typeof browserNonceHash !== 'string' || !/^[a-f0-9]{64}$/.test(browserNonceHash)) {
      throw new Error('Invalid Google OAuth browser binding.');
    }
    const row = this.db.prepare('SELECT owner_web_id,pending_secret,expires_at FROM google_health_oauth_pending WHERE state_hash=?').get(keyOf(state));
    if (!row || row.expires_at <= now) throw new Error('Google OAuth state expired or already used.');
    const pending = JSON.parse(openConnectionSecret(row.pending_secret, row.owner_web_id, STATE_CONTEXT));
    if (typeof pending.browserNonceHash !== 'string' || !/^[a-f0-9]{64}$/.test(pending.browserNonceHash) ||
        !timingSafeEqual(Buffer.from(pending.browserNonceHash, 'hex'), Buffer.from(browserNonceHash, 'hex'))) {
      throw new Error('Google OAuth browser mismatch.');
    }
    return row;
  }

  setAttemptOutcome(state, ownerWebId, outcome, now = Date.now()) {
    this.db.prepare('UPDATE google_health_oauth_attempts SET outcome=?, expires_at=? WHERE state_hash=? AND owner_web_id=? AND outcome=?')
      .run(outcome, now + STATE_TTL_MS, keyOf(state), ownerWebId, 'pending');
  }

  attemptStatus(ownerWebId, attemptId, now = Date.now()) {
    if (typeof attemptId !== 'string' || !/^[a-f0-9]{64}$/.test(attemptId)) return 'unknown';
    const row = this.db.prepare('SELECT outcome, expires_at FROM google_health_oauth_attempts WHERE state_hash=? AND owner_web_id=?').get(attemptId, ownerWebId);
    return row && row.expires_at > now ? row.outcome : 'unknown';
  }

  async completeBound({ state, code, browserNonceHash, clientSecret, fetcher = fetch, now = Date.now() }) {
    const row = this.boundPending({ state, browserNonceHash, now });
    try {
      return await this.complete({ state, code, expectedOwnerWebId: row.owner_web_id, clientSecret, fetcher, now });
    } catch (err) {
      this.db.transaction(() => {
        this.db.prepare('DELETE FROM google_health_oauth_pending WHERE state_hash=? AND owner_web_id=?').run(keyOf(state), row.owner_web_id);
        this.setAttemptOutcome(state, row.owner_web_id, 'failed', now);
      })();
      throw err;
    }
  }

  cancelBound({ state, browserNonceHash, now = Date.now() }) {
    const row = this.boundPending({ state, browserNonceHash, now });
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM google_health_oauth_pending WHERE state_hash=? AND owner_web_id=?').run(keyOf(state), row.owner_web_id);
      this.setAttemptOutcome(state, row.owner_web_id, 'failed', now);
    })();
  }

  save(ownerWebId, tokens) {
    if (!tokens || typeof tokens.accessToken !== 'string' || !tokens.accessToken || typeof tokens.refreshToken !== 'string' || !tokens.refreshToken || typeof tokens.clientId !== 'string' || !tokens.clientId || !Number.isFinite(tokens.expiresAt)) throw new Error('Invalid Google OAuth tokens.');
    const encrypted = sealConnectionSecret(JSON.stringify(tokens), ownerWebId, TOKEN_CONTEXT);
    this.db.prepare('INSERT INTO google_health_oauth_tokens(owner_web_id,encrypted_tokens) VALUES (?,?) ON CONFLICT(owner_web_id) DO UPDATE SET encrypted_tokens=excluded.encrypted_tokens').run(ownerWebId, encrypted);
  }

  // Server-side only. Never expose the return value through an HTTP API or logs.
  read(ownerWebId) {
    const row = this.db.prepare('SELECT encrypted_tokens FROM google_health_oauth_tokens WHERE owner_web_id=?').get(ownerWebId);
    if (!row) return null;
    return this.decode(row.encrypted_tokens, ownerWebId);
  }

  decode(encrypted, ownerWebId) {
    const tokens = JSON.parse(openConnectionSecret(encrypted, ownerWebId, TOKEN_CONTEXT));
    return GOOGLE_HEALTH_READ_SCOPES.every(scope => tokens.scopes?.includes(scope)) ? tokens : null;
  }

  async accessToken({ ownerWebId, clientSecret, fetcher = fetch, now = Date.now() }) {
    const snapshot = this.db.prepare('SELECT encrypted_tokens FROM google_health_oauth_tokens WHERE owner_web_id=?').get(ownerWebId);
    const saved = snapshot ? this.decode(snapshot.encrypted_tokens, ownerWebId) : null;
    if (!saved) throw new Error('Google Health account is not connected.');
    if (saved.expiresAt > now + 60_000) return saved.accessToken;
    const response = await refreshGoogleHealthToken({ refreshToken: saved.refreshToken, clientId: saved.clientId, clientSecret, fetcher });
    const updated = { ...saved, accessToken: response.access_token, refreshToken: response.refresh_token || saved.refreshToken, expiresAt: now + response.expires_in * 1000 };
    const encrypted = sealConnectionSecret(JSON.stringify(updated), ownerWebId, TOKEN_CONTEXT);
    const result = this.db.prepare('UPDATE google_health_oauth_tokens SET encrypted_tokens=? WHERE owner_web_id=? AND encrypted_tokens=?')
      .run(encrypted, ownerWebId, snapshot.encrypted_tokens);
    if (!result.changes) {
      const current = this.read(ownerWebId);
      if (current && current.expiresAt > now + 60_000) return current.accessToken;
      throw new Error('Google Health authorization changed during refresh.');
    }
    return response.access_token;
  }

  disconnect(ownerWebId) {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM google_health_oauth_tokens WHERE owner_web_id=?').run(ownerWebId);
      this.db.prepare('DELETE FROM google_health_oauth_pending WHERE owner_web_id=?').run(ownerWebId);
      this.db.prepare('DELETE FROM google_health_oauth_attempts WHERE owner_web_id=?').run(ownerWebId);
    })();
  }

  close() { this.db.close(); }
}
