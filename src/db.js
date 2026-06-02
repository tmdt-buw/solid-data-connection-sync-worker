import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { config } from "./config.js";
import { decryptFromDatabase, encryptForDatabase } from "./secrets.js";

const ensureParentDirectory = (filePath) => {
  const parent = path.dirname(filePath);
  fs.mkdirSync(parent, { recursive: true });
};

export class WorkerDatabase {
  constructor(dbPath = config.dbPath) {
    ensureParentDirectory(dbPath);
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.migrate();
  }

  migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS participants (
        web_id TEXT PRIMARY KEY,
        oidc_issuer TEXT NOT NULL,
        credential_id TEXT,
        credential_secret TEXT,
        credential_resource TEXT,
        connections_container_url TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        registered_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_state (
        web_id TEXT PRIMARY KEY,
        last_attempt_at TEXT,
        last_success_at TEXT,
        last_error TEXT,
        last_status TEXT,
        last_count INTEGER,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(web_id) REFERENCES participants(web_id)
      );
    `);
  }

  upsertParticipant(input) {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare("SELECT * FROM participants WHERE web_id = ?")
      .get(input.webId);

    this.db
      .prepare(`
        INSERT INTO participants (
          web_id,
          oidc_issuer,
          credential_id,
          credential_secret,
          credential_resource,
          connections_container_url,
          enabled,
          registered_at,
          updated_at
        )
        VALUES (@webId, @oidcIssuer, @credentialId, @credentialSecret,
          @credentialResource, @connectionsContainerUrl, @enabled,
          @registeredAt, @updatedAt)
        ON CONFLICT(web_id) DO UPDATE SET
          oidc_issuer = excluded.oidc_issuer,
          credential_id = excluded.credential_id,
          credential_secret = excluded.credential_secret,
          credential_resource = excluded.credential_resource,
          connections_container_url = excluded.connections_container_url,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at
      `)
      .run({
        webId: input.webId,
        oidcIssuer: input.oidcIssuer,
        credentialId: input.credentialId
          ? encryptForDatabase(input.credentialId, config.dbSecret)
          : existing?.credential_id || "",
        credentialSecret: input.credentialSecret
          ? encryptForDatabase(input.credentialSecret, config.dbSecret)
          : existing?.credential_secret || "",
        credentialResource:
          input.credentialResource || existing?.credential_resource || "",
        connectionsContainerUrl: input.connectionsContainerUrl || "",
        enabled: input.enabled === false ? 0 : 1,
        registeredAt: existing?.registered_at || now,
        updatedAt: now,
      });

    return this.getParticipant(input.webId);
  }

  getParticipant(webId) {
    const row = this.db
      .prepare("SELECT * FROM participants WHERE web_id = ?")
      .get(webId);
    return row ? this.mapParticipant(row) : null;
  }

  listParticipants() {
    return this.db
      .prepare("SELECT * FROM participants WHERE enabled = 1 ORDER BY web_id")
      .all()
      .map((row) => this.mapParticipant(row));
  }

  mapParticipant(row) {
    return {
      webId: row.web_id,
      oidcIssuer: row.oidc_issuer,
      credentialId: decryptFromDatabase(row.credential_id, config.dbSecret),
      credentialSecret: decryptFromDatabase(
        row.credential_secret,
        config.dbSecret
      ),
      credentialResource: row.credential_resource || "",
      connectionsContainerUrl: row.connections_container_url || "",
      enabled: Boolean(row.enabled),
      registeredAt: row.registered_at,
      updatedAt: row.updated_at,
    };
  }

  setParticipantEnabled(webId, enabled) {
    this.db
      .prepare(
        "UPDATE participants SET enabled = ?, updated_at = ? WHERE web_id = ?"
      )
      .run(enabled ? 1 : 0, new Date().toISOString(), webId);
  }

  updateState(webId, patch) {
    const current = this.getState(webId) || {};
    const next = {
      webId,
      lastAttemptAt: patch.lastAttemptAt ?? current.lastAttemptAt ?? "",
      lastSuccessAt: patch.lastSuccessAt ?? current.lastSuccessAt ?? "",
      lastError: patch.lastError ?? current.lastError ?? "",
      lastStatus: patch.lastStatus ?? current.lastStatus ?? "",
      lastCount:
        patch.lastCount !== undefined ? patch.lastCount : current.lastCount ?? 0,
      updatedAt: new Date().toISOString(),
    };

    this.db
      .prepare(`
        INSERT INTO sync_state (
          web_id,
          last_attempt_at,
          last_success_at,
          last_error,
          last_status,
          last_count,
          updated_at
        )
        VALUES (@webId, @lastAttemptAt, @lastSuccessAt, @lastError,
          @lastStatus, @lastCount, @updatedAt)
        ON CONFLICT(web_id) DO UPDATE SET
          last_attempt_at = excluded.last_attempt_at,
          last_success_at = excluded.last_success_at,
          last_error = excluded.last_error,
          last_status = excluded.last_status,
          last_count = excluded.last_count,
          updated_at = excluded.updated_at
      `)
      .run(next);

    return next;
  }

  getState(webId) {
    const row = this.db
      .prepare("SELECT * FROM sync_state WHERE web_id = ?")
      .get(webId);
    return row ? this.mapState(row) : null;
  }

  mapState(row) {
    return {
      webId: row.web_id,
      lastAttemptAt: row.last_attempt_at || "",
      lastSuccessAt: row.last_success_at || "",
      lastError: row.last_error || "",
      lastStatus: row.last_status || "",
      lastCount: row.last_count || 0,
      updatedAt: row.updated_at,
    };
  }
}
