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
    this.migrateEnvironmentalScenario();
  }

  migrateEnvironmentalScenario() {
    const existing = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'environmental_scenario_runs'"
      )
      .get();
    const createV2 = () => this.db.exec(`
      -- An intermediate multi-donor schema kept the original global partial
      -- index on active. IF NOT EXISTS below cannot replace it, so every donor
      -- after the first failed with UNIQUE(environmental_scenario_runs.active).
      -- Dropping it is safe and idempotent; the per-donor index is recreated
      -- immediately in the same migration.
      DROP INDEX IF EXISTS environmental_scenario_one_active;
      CREATE TABLE IF NOT EXISTS environmental_scenario_runs (
        run_key TEXT PRIMARY KEY,
        donor_key TEXT NOT NULL,
        scenario_run_id TEXT NOT NULL,
        dataset_identifier TEXT NOT NULL,
        catalog_dataset_url TEXT NOT NULL DEFAULT '',
        distribution_url TEXT NOT NULL,
        published_at TEXT NOT NULL,
        request_id TEXT NOT NULL UNIQUE,
        request_state TEXT NOT NULL DEFAULT 'not-requested',
        publication_scope TEXT NOT NULL DEFAULT 'dataspace',
        donation_mode TEXT NOT NULL DEFAULT 'snapshot',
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
        updated_at TEXT NOT NULL,
        UNIQUE(donor_key, scenario_run_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS environmental_scenario_one_active_per_donor
        ON environmental_scenario_runs(donor_key)
        WHERE active = 1;
      CREATE TABLE IF NOT EXISTS environmental_scenario_memberships (
        run_key TEXT NOT NULL,
        dataspace_id TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_key, dataspace_id),
        FOREIGN KEY(run_key) REFERENCES environmental_scenario_runs(run_key)
          ON DELETE CASCADE
      );
    `);

    if (!existing) {
      createV2();
      return;
    }
    const oldColumns = new Set(
      this.db
        .prepare("PRAGMA table_info(environmental_scenario_runs)")
        .all()
        .map((column) => column.name)
    );
    if (!oldColumns.has("donor_key")) {
      const fingerprint = oldColumns.has("source_fingerprint")
        ? "source_fingerprint"
        : "''";
      this.db.transaction(() => {
        this.db.exec("DROP INDEX IF EXISTS environmental_scenario_one_active");
        this.db.exec("ALTER TABLE environmental_scenario_runs RENAME TO environmental_scenario_runs_legacy");
        createV2();
        this.db.exec(`
          INSERT INTO environmental_scenario_runs (
            run_key, donor_key, scenario_run_id, dataset_identifier,
            catalog_dataset_url, distribution_url, published_at, request_id,
            request_state, request_attempted_at, request_sent_at, request_location,
            access_state, last_checked_at, last_success_at, source_etag,
            source_fingerprint, active, discovered_at, archived_at,
            last_error_code, updated_at
          )
          SELECT
            'legacy:' || scenario_run_id, 'legacy', scenario_run_id,
            dataset_identifier, catalog_dataset_url, distribution_url, published_at,
            request_id, request_state, request_attempted_at, request_sent_at,
            request_location, access_state, last_checked_at, last_success_at,
            source_etag, ${fingerprint}, active, discovered_at, archived_at,
            last_error_code, updated_at
          FROM environmental_scenario_runs_legacy;
          INSERT INTO environmental_scenario_memberships (
            run_key, dataspace_id, active, updated_at
          )
          SELECT run_key, 'legacy', active, updated_at
          FROM environmental_scenario_runs;
          DROP TABLE environmental_scenario_runs_legacy;
        `);
      })();
      return;
    }
    createV2();
    if (!oldColumns.has("donation_mode")) {
      this.db.exec("ALTER TABLE environmental_scenario_runs ADD COLUMN donation_mode TEXT NOT NULL DEFAULT 'snapshot'");
    }
    if (!oldColumns.has("publication_scope")) {
      // Previously issued requests keep their original audience after upgrade.
      this.db.exec("ALTER TABLE environmental_scenario_runs ADD COLUMN publication_scope TEXT NOT NULL DEFAULT 'dataspace'");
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
    const donorKey = String(input.donorKey || "legacy");
    const runKey = `${donorKey}:${input.scenarioRunId}`;
    const dataspaceIds = [...new Set(
      (input.dataspaceIds?.length ? input.dataspaceIds : ["legacy"])
        .map((value) => String(value || "").trim())
        .filter(Boolean)
    )];
    const activate = this.db.transaction(() => {
      const current = this.db
        .prepare(
          "SELECT * FROM environmental_scenario_runs WHERE donor_key = ? AND active = 1"
        )
        .get(donorKey);
      if (current?.scenario_run_id === input.scenarioRunId) {
        if (
          current.distribution_url !== input.distributionUrl ||
          current.dataset_identifier !== input.datasetIdentifier ||
          current.catalog_dataset_url !== (input.catalogDatasetUrl || "") ||
          current.published_at !== input.publishedAt
        ) {
          throw new Error("Active environmental scenario marker changed.");
        }
        // Registry memberships may change while a marker is still visible. They
        // are allowed to follow discovery only until the one-shot access request
        // is claimed. Afterwards the request and every cached contribution stay
        // bound to the exact dataspaces the donor consented to.
        if (current.request_state === "not-requested") {
          this.replaceEnvironmentalMemberships(current.run_key, dataspaceIds, true);
        }
        return {
          outcome: "active",
          run: this.getEnvironmentalRun(input.scenarioRunId, donorKey),
        };
      }

      const existing = this.db
        .prepare(
          "SELECT * FROM environmental_scenario_runs WHERE donor_key = ? AND scenario_run_id = ?"
        )
        .get(donorKey, input.scenarioRunId);
      if (existing) {
        return { outcome: "replay", run: this.mapEnvironmentalRun(existing) };
      }

      // A UUID migrated from the original single-donor implementation must not
      // be requested again merely because registry discovery now assigns the
      // same marker to a hashed donor key. The one safe exception is the active,
      // already granted legacy run for the explicitly configured former owner.
      // Rekeying only donor_key keeps the original request, access/fingerprint
      // state, run_key, and frozen legacy membership intact.
      if (donorKey !== "legacy") {
        const legacy = this.db
          .prepare(
            "SELECT * FROM environmental_scenario_runs WHERE donor_key = 'legacy' AND scenario_run_id = ?"
          )
          .get(input.scenarioRunId);
        if (legacy) {
          const markerMatches =
            legacy.dataset_identifier === input.datasetIdentifier &&
            legacy.catalog_dataset_url === (input.catalogDatasetUrl || "") &&
            legacy.distribution_url === input.distributionUrl &&
            legacy.published_at === input.publishedAt;
          if (
            input.allowLegacyRekey === true &&
            !current &&
            legacy.active === 1 &&
            legacy.request_state === "sent" &&
            legacy.access_state === "ready" &&
            markerMatches
          ) {
            const rekeyed = this.db
              .prepare(`
                UPDATE environmental_scenario_runs
                SET donor_key = ?
                WHERE run_key = ?
                  AND donor_key = 'legacy'
                  AND active = 1
                  AND request_state = 'sent'
                  AND access_state = 'ready'
                  AND scenario_run_id = ?
                  AND dataset_identifier = ?
                  AND catalog_dataset_url = ?
                  AND distribution_url = ?
                  AND published_at = ?
              `)
              .run(
                donorKey,
                legacy.run_key,
                input.scenarioRunId,
                input.datasetIdentifier,
                input.catalogDatasetUrl || "",
                input.distributionUrl,
                input.publishedAt
              );
            if (rekeyed.changes === 1) {
              return {
                outcome: "rehydrated",
                run: this.getEnvironmentalRun(input.scenarioRunId, donorKey),
              };
            }
          }
          return { outcome: "replay", run: this.mapEnvironmentalRun(legacy) };
        }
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
            WHERE run_key = ?
          `)
          .run(now, now, current.run_key);
        this.replaceEnvironmentalMemberships(current.run_key, [], false);
      }

      this.db
        .prepare(`
          INSERT INTO environmental_scenario_runs (
            run_key,
            donor_key,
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
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'not-requested', 'checking', 1, ?, ?)
        `)
        .run(
          runKey,
          donorKey,
          input.scenarioRunId,
          input.datasetIdentifier,
          input.catalogDatasetUrl || "",
          input.distributionUrl,
          input.publishedAt,
          input.requestId,
          now,
          now
        );
      this.replaceEnvironmentalMemberships(runKey, dataspaceIds, true);

      return {
        outcome: "created",
        run: this.getActiveEnvironmentalRun(donorKey),
      };
    });
    return activate();
  }

  replaceEnvironmentalMemberships(runKey, dataspaceIds, active = true) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE environmental_scenario_memberships SET active = 0, updated_at = ? WHERE run_key = ?"
      )
      .run(now, runKey);
    const insert = this.db.prepare(`
      INSERT INTO environmental_scenario_memberships (
        run_key, dataspace_id, active, updated_at
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT(run_key, dataspace_id) DO UPDATE SET
        active = excluded.active,
        updated_at = excluded.updated_at
    `);
    for (const dataspaceId of dataspaceIds) {
      insert.run(runKey, dataspaceId, active ? 1 : 0, now);
    }
  }

  getEnvironmentalMemberships(runKey, { activeOnly = true } = {}) {
    const rows = this.db
      .prepare(`
        SELECT dataspace_id FROM environmental_scenario_memberships
        WHERE run_key = ? ${activeOnly ? "AND active = 1" : ""}
        ORDER BY dataspace_id
      `)
      .all(runKey);
    return rows.map((row) => row.dataspace_id);
  }

  getActiveEnvironmentalRun(donorKey = "legacy") {
    const row = this.db
      .prepare(
        "SELECT * FROM environmental_scenario_runs WHERE donor_key = ? AND active = 1"
      )
      .get(donorKey);
    return row ? this.mapEnvironmentalRun(row) : null;
  }

  listActiveEnvironmentalRuns() {
    return this.db
      .prepare(
        "SELECT * FROM environmental_scenario_runs WHERE active = 1 ORDER BY donor_key"
      )
      .all()
      .map((row) => this.mapEnvironmentalRun(row));
  }

  getEnvironmentalRun(scenarioRunId, donorKey = "legacy") {
    const row = this.db
      .prepare(
        "SELECT * FROM environmental_scenario_runs WHERE donor_key = ? AND scenario_run_id = ?"
      )
      .get(donorKey, scenarioRunId);
    return row ? this.mapEnvironmentalRun(row) : null;
  }

  archiveActiveEnvironmentalRun(errorCode = "reset", donorKey = "legacy") {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(`
        UPDATE environmental_scenario_runs
        SET active = 0,
            archived_at = ?,
            access_state = 'archived',
            last_error_code = ?,
            updated_at = ?
        WHERE donor_key = ? AND active = 1
      `)
      .run(now, errorCode, now, donorKey);
    if (result.changes) {
      this.db
        .prepare(`
          UPDATE environmental_scenario_memberships
          SET active = 0, updated_at = ?
          WHERE run_key IN (
            SELECT run_key FROM environmental_scenario_runs
            WHERE donor_key = ? AND active = 0
          )
        `)
        .run(now, donorKey);
    }
    return result.changes > 0;
  }

  claimEnvironmentalRequest(
    scenarioRunId,
    attemptedAt,
    donorKey = "legacy",
    dataspaceIds,
    publicationScope = "dataspace",
    donationMode = "snapshot"
  ) {
    if (!["dataspace", "shared"].includes(publicationScope)) {
      throw new Error("Unsupported environmental publication scope.");
    }
    if (!["snapshot", "continuous"].includes(donationMode)) throw new Error("Unsupported donation mode.");
    const claim = this.db.transaction(() => {
      const result = this.db
        .prepare(`
          UPDATE environmental_scenario_runs
          SET request_state = 'sending',
              publication_scope = ?,
              donation_mode = ?,
              request_attempted_at = ?,
              updated_at = ?
          WHERE donor_key = ?
            AND scenario_run_id = ?
            AND active = 1
            AND request_state = 'not-requested'
        `)
        .run(publicationScope, donationMode, attemptedAt, attemptedAt, donorKey, scenarioRunId);
      if (result.changes !== 1) return false;

      if (Array.isArray(dataspaceIds)) {
        const row = this.db
          .prepare(
            "SELECT run_key FROM environmental_scenario_runs WHERE donor_key = ? AND scenario_run_id = ?"
          )
          .get(donorKey, scenarioRunId);
        const frozenIds = [...new Set(
          dataspaceIds
            .map((value) => String(value || "").trim())
            .filter(Boolean)
        )].sort();
        if (!row || !frozenIds.length) {
          throw new Error("Environmental scenario memberships cannot be frozen.");
        }
        this.replaceEnvironmentalMemberships(row.run_key, frozenIds, true);
      }
      return true;
    });
    return claim();
  }

  updateEnvironmentalRun(scenarioRunId, patch = {}, donorKey = "legacy") {
    const current = this.getEnvironmentalRun(scenarioRunId, donorKey);
    if (!current) return null;
    if (patch.donationMode !== undefined && !["snapshot", "continuous"].includes(patch.donationMode)) {
      throw new Error("Unsupported donation mode.");
    }
    const next = {
      donorKey,
      scenarioRunId,
      donationMode: patch.donationMode ?? current.donationMode,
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
        SET donation_mode = @donationMode,
            request_state = @requestState,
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
        WHERE donor_key = @donorKey AND scenario_run_id = @scenarioRunId
      `)
      .run(next);
    return this.getEnvironmentalRun(scenarioRunId, donorKey);
  }

  mapEnvironmentalRun(row) {
    return {
      runKey: row.run_key,
      donorKey: row.donor_key,
      scenarioRunId: row.scenario_run_id,
      datasetIdentifier: row.dataset_identifier,
      catalogDatasetUrl: row.catalog_dataset_url || "",
      distributionUrl: row.distribution_url,
      publishedAt: row.published_at,
      requestId: row.request_id,
      requestState: row.request_state,
      publicationScope: row.publication_scope,
      donationMode: row.donation_mode,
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
      dataspaceIds: this.getEnvironmentalMemberships(row.run_key),
      updatedAt: row.updated_at,
    };
  }
}
