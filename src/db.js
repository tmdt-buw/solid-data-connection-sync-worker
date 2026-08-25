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

      CREATE TABLE IF NOT EXISTS environmental_scenario_runs (
        scenario_run_id TEXT PRIMARY KEY,
        dataset_identifier TEXT NOT NULL,
        catalog_dataset_url TEXT NOT NULL DEFAULT '',
        distribution_url TEXT NOT NULL,
        published_at TEXT NOT NULL,
        request_id TEXT NOT NULL UNIQUE,
        request_state TEXT NOT NULL DEFAULT 'not-requested',
        request_attempted_at TEXT NOT NULL DEFAULT '',
        request_sent_at TEXT NOT NULL DEFAULT '',
        request_location TEXT NOT NULL DEFAULT '',
        access_state TEXT NOT NULL DEFAULT 'checking',
        last_checked_at TEXT NOT NULL DEFAULT '',
        last_success_at TEXT NOT NULL DEFAULT '',
        source_etag TEXT NOT NULL DEFAULT '',
        source_fingerprint TEXT NOT NULL DEFAULT '',
        active INTEGER NOT NULL DEFAULT 1,
        discovered_at TEXT NOT NULL,
        archived_at TEXT NOT NULL DEFAULT '',
        last_error_code TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE UNIQUE INDEX IF NOT EXISTS environmental_scenario_one_active
        ON environmental_scenario_runs(active)
        WHERE active = 1;
    `);

    const environmentalColumns = new Set(
      this.db
        .prepare("PRAGMA table_info(environmental_scenario_runs)")
        .all()
        .map((column) => column.name)
    );
    if (!environmentalColumns.has("source_fingerprint")) {
      this.db.exec(
        "ALTER TABLE environmental_scenario_runs ADD COLUMN source_fingerprint TEXT NOT NULL DEFAULT ''"
      );
    }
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

  activateEnvironmentalRun(input) {
    const activate = this.db.transaction(() => {
      const current = this.db
        .prepare("SELECT * FROM environmental_scenario_runs WHERE active = 1")
        .get();
      if (current?.scenario_run_id === input.scenarioRunId) {
        if (
          current.distribution_url !== input.distributionUrl ||
          current.dataset_identifier !== input.datasetIdentifier ||
          current.catalog_dataset_url !== (input.catalogDatasetUrl || "") ||
          current.published_at !== input.publishedAt
        ) {
          throw new Error("Active environmental scenario marker changed.");
        }
        return { outcome: "active", run: this.mapEnvironmentalRun(current) };
      }

      const existing = this.db
        .prepare(
          "SELECT * FROM environmental_scenario_runs WHERE scenario_run_id = ?"
        )
        .get(input.scenarioRunId);
      if (existing) {
        return { outcome: "replay", run: this.mapEnvironmentalRun(existing) };
      }

      const now = new Date().toISOString();
      if (current) {
        this.db
          .prepare(`
            UPDATE environmental_scenario_runs
            SET active = 0,
                archived_at = ?,
                access_state = 'archived',
                last_error_code = 'superseded',
                updated_at = ?
            WHERE scenario_run_id = ?
          `)
          .run(now, now, current.scenario_run_id);
      }

      this.db
        .prepare(`
          INSERT INTO environmental_scenario_runs (
            scenario_run_id,
            dataset_identifier,
            catalog_dataset_url,
            distribution_url,
            published_at,
            request_id,
            request_state,
            access_state,
            active,
            discovered_at,
            updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, 'not-requested', 'checking', 1, ?, ?)
        `)
        .run(
          input.scenarioRunId,
          input.datasetIdentifier,
          input.catalogDatasetUrl || "",
          input.distributionUrl,
          input.publishedAt,
          input.requestId,
          now,
          now
        );

      return {
        outcome: "created",
        run: this.getActiveEnvironmentalRun(),
      };
    });
    return activate();
  }

  getActiveEnvironmentalRun() {
    const row = this.db
      .prepare("SELECT * FROM environmental_scenario_runs WHERE active = 1")
      .get();
    return row ? this.mapEnvironmentalRun(row) : null;
  }

  getEnvironmentalRun(scenarioRunId) {
    const row = this.db
      .prepare(
        "SELECT * FROM environmental_scenario_runs WHERE scenario_run_id = ?"
      )
      .get(scenarioRunId);
    return row ? this.mapEnvironmentalRun(row) : null;
  }

  archiveActiveEnvironmentalRun(errorCode = "reset") {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(`
        UPDATE environmental_scenario_runs
        SET active = 0,
            archived_at = ?,
            access_state = 'archived',
            last_error_code = ?,
            updated_at = ?
        WHERE active = 1
      `)
      .run(now, errorCode, now);
    return result.changes > 0;
  }

  claimEnvironmentalRequest(scenarioRunId, attemptedAt) {
    const result = this.db
      .prepare(`
        UPDATE environmental_scenario_runs
        SET request_state = 'sending',
            request_attempted_at = ?,
            updated_at = ?
        WHERE scenario_run_id = ?
          AND active = 1
          AND request_state = 'not-requested'
      `)
      .run(attemptedAt, attemptedAt, scenarioRunId);
    return result.changes === 1;
  }

  updateEnvironmentalRun(scenarioRunId, patch = {}) {
    const current = this.getEnvironmentalRun(scenarioRunId);
    if (!current) return null;
    const next = {
      scenarioRunId,
      requestState: patch.requestState ?? current.requestState,
      requestAttemptedAt:
        patch.requestAttemptedAt ?? current.requestAttemptedAt,
      requestSentAt: patch.requestSentAt ?? current.requestSentAt,
      requestLocation: patch.requestLocation ?? current.requestLocation,
      accessState: patch.accessState ?? current.accessState,
      lastCheckedAt: patch.lastCheckedAt ?? current.lastCheckedAt,
      lastSuccessAt: patch.lastSuccessAt ?? current.lastSuccessAt,
      sourceEtag: patch.sourceEtag ?? current.sourceEtag,
      sourceFingerprint:
        patch.sourceFingerprint ?? current.sourceFingerprint,
      lastErrorCode: patch.lastErrorCode ?? current.lastErrorCode,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(`
        UPDATE environmental_scenario_runs
        SET request_state = @requestState,
            request_attempted_at = @requestAttemptedAt,
            request_sent_at = @requestSentAt,
            request_location = @requestLocation,
            access_state = @accessState,
            last_checked_at = @lastCheckedAt,
            last_success_at = @lastSuccessAt,
            source_etag = @sourceEtag,
            source_fingerprint = @sourceFingerprint,
            last_error_code = @lastErrorCode,
            updated_at = @updatedAt
        WHERE scenario_run_id = @scenarioRunId
      `)
      .run(next);
    return this.getEnvironmentalRun(scenarioRunId);
  }

  mapEnvironmentalRun(row) {
    return {
      scenarioRunId: row.scenario_run_id,
      datasetIdentifier: row.dataset_identifier,
      catalogDatasetUrl: row.catalog_dataset_url || "",
      distributionUrl: row.distribution_url,
      publishedAt: row.published_at,
      requestId: row.request_id,
      requestState: row.request_state,
      requestAttemptedAt: row.request_attempted_at || "",
      requestSentAt: row.request_sent_at || "",
      requestLocation: row.request_location || "",
      accessState: row.access_state,
      lastCheckedAt: row.last_checked_at || "",
      lastSuccessAt: row.last_success_at || "",
      sourceEtag: row.source_etag || "",
      sourceFingerprint: row.source_fingerprint || "",
      active: Boolean(row.active),
      discoveredAt: row.discovered_at,
      archivedAt: row.archived_at || "",
      lastErrorCode: row.last_error_code || "",
      updatedAt: row.updated_at,
    };
  }
}
