import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { WorkerDatabase } from "../src/db.js";

const runInput = (scenarioRunId, requestId) => ({
  scenarioRunId,
  datasetIdentifier: `solid-tours-activity-${scenarioRunId}`,
  catalogDatasetUrl: "https://pod.example/catalog/activity.ttl#it",
  distributionUrl: `https://pod.example/laura/solid-tours/runs/${scenarioRunId}/activity.geojson`,
  publishedAt: "2026-08-20T12:00:00.000Z",
  requestId,
});

test("environmental run state is durable, single-active, and request-deduplicated", () => {
  const directory = mkdtempSync(join(tmpdir(), "environmental-worker-"));
  const dbPath = join(directory, "worker.sqlite");
  const firstId = "123e4567-e89b-42d3-a456-426614174000";
  const secondId = "123e4567-e89b-42d3-a456-426614174001";
  try {
    const store = new WorkerDatabase(dbPath);
    assert.equal(
      store.activateEnvironmentalRun(runInput(firstId, "request-one")).outcome,
      "created"
    );
    assert.equal(
      store.activateEnvironmentalRun(runInput(firstId, "ignored-request")).outcome,
      "active"
    );
    assert.throws(
      () =>
        store.activateEnvironmentalRun({
          ...runInput(firstId, "ignored-request"),
          catalogDatasetUrl: "https://pod.example/catalog/changed.ttl#it",
        }),
      /marker changed/
    );
    assert.equal(
      store.claimEnvironmentalRequest(firstId, "2026-08-20T12:01:00.000Z"),
      true
    );
    assert.equal(
      store.claimEnvironmentalRequest(firstId, "2026-08-20T12:02:00.000Z"),
      false
    );
    store.updateEnvironmentalRun(firstId, {
      requestState: "sent",
      requestSentAt: "2026-08-20T12:01:01.000Z",
      accessState: "waiting",
      sourceFingerprint: "sha256-test-fingerprint",
    });
    store.db.close();

    const reopened = new WorkerDatabase(dbPath);
    assert.equal(reopened.getActiveEnvironmentalRun().requestState, "sent");
    assert.equal(
      reopened.getActiveEnvironmentalRun().sourceFingerprint,
      "sha256-test-fingerprint"
    );
    assert.equal(
      reopened.activateEnvironmentalRun(runInput(secondId, "request-two")).outcome,
      "created"
    );
    assert.equal(reopened.getActiveEnvironmentalRun().scenarioRunId, secondId);
    assert.equal(reopened.getEnvironmentalRun(firstId).active, false);
    assert.equal(
      reopened.activateEnvironmentalRun(runInput(firstId, "request-three")).outcome,
      "replay"
    );
    assert.equal(reopened.getActiveEnvironmentalRun().scenarioRunId, secondId);
    reopened.db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("environmental runs are active per donor and memberships remain partitioned", () => {
  const directory = mkdtempSync(join(tmpdir(), "environmental-multi-donor-"));
  const store = new WorkerDatabase(join(directory, "worker.sqlite"));
  const firstId = "123e4567-e89b-42d3-a456-426614174010";
  const secondId = "123e4567-e89b-42d3-a456-426614174011";
  try {
    store.activateEnvironmentalRun({
      ...runInput(firstId, "request-a"),
      donorKey: "donor-a",
      dataspaceIds: ["test", "test2"],
    });
    store.activateEnvironmentalRun({
      ...runInput(secondId, "request-b"),
      donorKey: "donor-b",
      dataspaceIds: ["test2"],
    });
    assert.equal(store.listActiveEnvironmentalRuns().length, 2);
    assert.deepEqual(
      store.getActiveEnvironmentalRun("donor-a").dataspaceIds,
      ["test", "test2"]
    );
    assert.deepEqual(
      store.getActiveEnvironmentalRun("donor-b").dataspaceIds,
      ["test2"]
    );
    assert.equal(
      store.claimEnvironmentalRequest(
        firstId,
        "2026-08-20T12:01:00.000Z",
        "donor-a"
      ),
      true
    );
    assert.equal(
      store.claimEnvironmentalRequest(
        firstId,
        "2026-08-20T12:02:00.000Z",
        "donor-a"
      ),
      false
    );
    store.archiveActiveEnvironmentalRun("revoked", "donor-a");
    assert.equal(store.getActiveEnvironmentalRun("donor-a"), null);
    assert.equal(store.getActiveEnvironmentalRun("donor-b").scenarioRunId, secondId);
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("dataspace memberships freeze atomically with the first access request", () => {
  const directory = mkdtempSync(join(tmpdir(), "environmental-membership-freeze-"));
  const store = new WorkerDatabase(join(directory, "worker.sqlite"));
  const runId = "123e4567-e89b-42d3-a456-426614174012";
  try {
    store.activateEnvironmentalRun({
      ...runInput(runId, "request-freeze"),
      donorKey: "donor-a",
      dataspaceIds: ["test"],
    });
    store.activateEnvironmentalRun({
      ...runInput(runId, "ignored-before-claim"),
      donorKey: "donor-a",
      dataspaceIds: ["test", "test2"],
    });
    assert.deepEqual(store.getActiveEnvironmentalRun("donor-a").dataspaceIds, [
      "test",
      "test2",
    ]);
    assert.equal(
      store.claimEnvironmentalRequest(
        runId,
        "2026-08-20T12:01:00.000Z",
        "donor-a",
        ["test"]
      ),
      true
    );
    assert.deepEqual(store.getActiveEnvironmentalRun("donor-a").dataspaceIds, [
      "test",
    ]);

    store.activateEnvironmentalRun({
      ...runInput(runId, "ignored-after-claim"),
      donorKey: "donor-a",
      dataspaceIds: ["test2", "new-space"],
    });
    assert.deepEqual(
      store.getActiveEnvironmentalRun("donor-a").dataspaceIds,
      ["test"],
      "later registry membership changes must not expand donor consent"
    );
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a migrated legacy run id is replay-protected for discovered donors", () => {
  const directory = mkdtempSync(join(tmpdir(), "environmental-legacy-replay-"));
  const store = new WorkerDatabase(join(directory, "worker.sqlite"));
  const runId = "123e4567-e89b-42d3-a456-426614174013";
  try {
    store.activateEnvironmentalRun(runInput(runId, "legacy-request"));
    store.archiveActiveEnvironmentalRun("reset");
    const activation = store.activateEnvironmentalRun({
      ...runInput(runId, "new-request-must-not-be-used"),
      donorKey: "discovered-donor",
      dataspaceIds: ["test"],
    });
    assert.equal(activation.outcome, "replay");
    assert.equal(store.getActiveEnvironmentalRun("discovered-donor"), null);
    assert.equal(
      store.claimEnvironmentalRequest(
        runId,
        "2026-08-20T12:02:00.000Z",
        "discovered-donor",
        ["test"]
      ),
      false
    );
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("legacy single-run schema migrates without losing request state", () => {
  const directory = mkdtempSync(join(tmpdir(), "environmental-migration-"));
  const dbPath = join(directory, "worker.sqlite");
  const runId = "123e4567-e89b-42d3-a456-426614174020";
  const legacy = new Database(dbPath);
  legacy.exec(`
    CREATE TABLE environmental_scenario_runs (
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
  `);
  legacy.prepare(`
    INSERT INTO environmental_scenario_runs (
      scenario_run_id, dataset_identifier, catalog_dataset_url,
      distribution_url, published_at, request_id, request_state,
      access_state, source_fingerprint, active, discovered_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 'sent', 'ready', ?, 1, ?, ?)
  `).run(
    runId,
    `solid-tours-activity-${runId}`,
    "https://pod.example/catalog/activity.ttl#it",
    `https://pod.example/solid-tours/runs/${runId}/activity.geojson`,
    "2026-08-20T12:00:00.000Z",
    "legacy-request",
    "legacy-fingerprint",
    "2026-08-20T12:00:00.000Z",
    "2026-08-20T12:00:00.000Z"
  );
  legacy.close();

  try {
    const store = new WorkerDatabase(dbPath);
    const migrated = store.getActiveEnvironmentalRun();
    assert.equal(migrated.scenarioRunId, runId);
    assert.equal(migrated.donorKey, "legacy");
    assert.equal(migrated.requestState, "sent");
    assert.equal(migrated.sourceFingerprint, "legacy-fingerprint");
    assert.deepEqual(migrated.dataspaceIds, ["legacy"]);
    store.db.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
