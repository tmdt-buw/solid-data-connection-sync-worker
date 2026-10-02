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

test("request scope is durable and cannot be expanded by rediscovery or retry", () => {
  const directory = mkdtempSync(join(tmpdir(), "environmental-scope-"));
  const dbPath = join(directory, "worker.sqlite");
  let store = new WorkerDatabase(dbPath);
  try {
    store.activateEnvironmentalRun({ ...runInput("old-run", "old-request"), donorKey: "old", dataspaceIds: ["test"] });
    store.claimEnvironmentalRequest("old-run", "2026-09-05T10:00:00.000Z", "old", ["test"]);
    // Simulate an existing multi-donor database from before this migration.
    store.db.exec("ALTER TABLE environmental_scenario_runs DROP COLUMN publication_scope");
    store.db.close();
    store = new WorkerDatabase(dbPath);
    assert.equal(store.getActiveEnvironmentalRun("old").publicationScope, "dataspace");
    assert.equal(store.claimEnvironmentalRequest("old-run", "2026-09-05T11:00:00.000Z", "old", ["test", "test2"], "shared"), false);
    assert.equal(store.getActiveEnvironmentalRun("old").publicationScope, "dataspace");
    assert.deepEqual(store.getActiveEnvironmentalRun("old").dataspaceIds, ["test"]);

    store.activateEnvironmentalRun({ ...runInput("new-run", "new-request"), donorKey: "new", dataspaceIds: ["test"] });
    assert.equal(store.claimEnvironmentalRequest("new-run", "2026-09-05T11:00:00.000Z", "new", ["test"], "shared"), true);
    assert.equal(store.getActiveEnvironmentalRun("new").publicationScope, "shared");
    assert.equal(store.claimEnvironmentalRequest("new-run", "2026-09-05T12:00:00.000Z", "new", ["test"], "dataspace"), false);
    store.db.close();
    store = new WorkerDatabase(dbPath);
    assert.equal(store.getActiveEnvironmentalRun("old").publicationScope, "dataspace");
    assert.equal(store.getActiveEnvironmentalRun("new").publicationScope, "shared");
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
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

test("migration removes the obsolete global active-run index", () => {
  const directory = mkdtempSync(join(tmpdir(), "environmental-global-index-"));
  const dbPath = join(directory, "worker.sqlite");
  const firstId = "123e4567-e89b-42d3-a456-426614174040";
  const secondId = "123e4567-e89b-42d3-a456-426614174041";
  try {
    const initial = new WorkerDatabase(dbPath);
    initial.activateEnvironmentalRun({
      ...runInput(firstId, "request-a"),
      donorKey: "donor-a",
      dataspaceIds: ["test"],
    });
    initial.db.exec(`
      CREATE UNIQUE INDEX environmental_scenario_one_active
        ON environmental_scenario_runs(active)
        WHERE active = 1;
    `);
    initial.db.close();

    const migrated = new WorkerDatabase(dbPath);
    const indexNames = migrated.db
      .prepare(`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'environmental_scenario_runs'
      `)
      .all()
      .map(({ name }) => name);
    assert.equal(indexNames.includes("environmental_scenario_one_active"), false);
    assert.equal(
      indexNames.includes("environmental_scenario_one_active_per_donor"),
      true
    );
    assert.equal(
      migrated.activateEnvironmentalRun({
        ...runInput(secondId, "request-b"),
        donorKey: "donor-b",
        dataspaceIds: ["test"],
      }).outcome,
      "created"
    );
    assert.equal(migrated.listActiveEnvironmentalRuns().length, 2);
    migrated.db.close();
  } finally {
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
      allowLegacyRekey: true,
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

test("an active granted legacy run rekeys without widening frozen consent", () => {
  const directory = mkdtempSync(join(tmpdir(), "environmental-legacy-rekey-"));
  const store = new WorkerDatabase(join(directory, "worker.sqlite"));
  const runId = "123e4567-e89b-42d3-a456-426614174014";
  try {
    store.activateEnvironmentalRun(runInput(runId, "legacy-request"));
    store.claimEnvironmentalRequest(
      runId,
      "2026-08-20T12:01:00.000Z",
      "legacy",
      ["legacy"]
    );
    store.updateEnvironmentalRun(runId, {
      requestState: "sent",
      requestSentAt: "2026-08-20T12:01:01.000Z",
      requestLocation: "https://pod.example/inbox/access-request.ttl",
      accessState: "ready",
      lastCheckedAt: "2026-08-20T12:02:00.000Z",
      lastSuccessAt: "2026-08-20T12:02:00.000Z",
      sourceEtag: '"activity-v1"',
      sourceFingerprint: "sha256-frozen-snapshot",
    });
    const before = store.getActiveEnvironmentalRun("legacy");

    const activation = store.activateEnvironmentalRun({
      ...runInput(runId, "must-not-replace-request"),
      donorKey: "configured-owner-donor-key",
      dataspaceIds: ["test", "stadt-wuppertal"],
      allowLegacyRekey: true,
    });

    assert.equal(activation.outcome, "rehydrated");
    assert.equal(store.getActiveEnvironmentalRun("legacy"), null);
    const rehydrated = store.getActiveEnvironmentalRun(
      "configured-owner-donor-key"
    );
    assert.equal(rehydrated.runKey, before.runKey);
    assert.equal(rehydrated.requestId, before.requestId);
    assert.equal(rehydrated.requestState, "sent");
    assert.equal(rehydrated.requestLocation, before.requestLocation);
    assert.equal(rehydrated.accessState, "ready");
    assert.equal(rehydrated.lastSuccessAt, before.lastSuccessAt);
    assert.equal(rehydrated.sourceEtag, before.sourceEtag);
    assert.equal(rehydrated.sourceFingerprint, before.sourceFingerprint);
    assert.deepEqual(
      rehydrated.dataspaceIds,
      ["legacy"],
      "registry discovery must not widen the consent scope of a migrated request"
    );
    assert.equal(store.listActiveEnvironmentalRuns().length, 1);
    assert.equal(
      store.claimEnvironmentalRequest(
        runId,
        "2026-08-20T12:03:00.000Z",
        "configured-owner-donor-key",
        ["test"]
      ),
      false,
      "the already sent request must never be claimed a second time"
    );
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("legacy rekey requires owner authorization, exact metadata, and ready state", () => {
  const cases = [
    {
      name: "owner-not-authorized",
      patch: {},
      activation: { allowLegacyRekey: false },
    },
    {
      name: "dataset-identifier-changed",
      patch: {},
      activation: {
        allowLegacyRekey: true,
        datasetIdentifier: "solid-tours-activity-changed",
      },
    },
    {
      name: "catalog-dataset-url-changed",
      patch: {},
      activation: {
        allowLegacyRekey: true,
        catalogDatasetUrl: "https://pod.example/catalog/changed.ttl#it",
      },
    },
    {
      name: "distribution-url-changed",
      patch: {},
      activation: {
        allowLegacyRekey: true,
        distributionUrl:
          "https://pod.example/laura/solid-tours/runs/changed/activity.geojson",
      },
    },
    {
      name: "published-at-changed",
      patch: {},
      activation: {
        allowLegacyRekey: true,
        publishedAt: "2026-08-20T12:00:00.001Z",
      },
    },
    {
      name: "request-not-sent",
      patch: { requestState: "sending" },
      activation: { allowLegacyRekey: true },
    },
    {
      name: "access-not-ready",
      patch: { accessState: "waiting" },
      activation: { allowLegacyRekey: true },
    },
  ];
  for (const [index, item] of cases.entries()) {
    const directory = mkdtempSync(
      join(tmpdir(), `environmental-legacy-rekey-${item.name}-`)
    );
    const store = new WorkerDatabase(join(directory, "worker.sqlite"));
    const runId = `123e4567-e89b-42d3-a456-42661417402${index + 1}`;
    try {
      store.activateEnvironmentalRun(runInput(runId, `legacy-${item.name}`));
      store.claimEnvironmentalRequest(
        runId,
        "2026-08-20T12:01:00.000Z",
        "legacy",
        ["legacy"]
      );
      store.updateEnvironmentalRun(runId, {
        requestState: "sent",
        accessState: "ready",
        sourceFingerprint: "sha256-frozen-snapshot",
        ...item.patch,
      });

      const activation = store.activateEnvironmentalRun({
        ...runInput(runId, `replacement-${item.name}`),
        donorKey: "discovered-donor",
        dataspaceIds: ["test"],
        ...item.activation,
      });

      assert.equal(activation.outcome, "replay", item.name);
      assert.equal(store.getActiveEnvironmentalRun("discovered-donor"), null);
      assert.equal(store.getActiveEnvironmentalRun("legacy").scenarioRunId, runId);
      assert.deepEqual(store.getActiveEnvironmentalRun("legacy").dataspaceIds, [
        "legacy",
      ]);
    } finally {
      store.db.close();
      rmSync(directory, { recursive: true, force: true });
    }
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


test("donation mode migrates to snapshot and is frozen with the request", () => {
  const store = new WorkerDatabase(":memory:");
  try {
    store.activateEnvironmentalRun(runInput("old", "old-request"));
    store.claimEnvironmentalRequest("old", "2026-10-02T10:00:00Z");
    store.db.exec("ALTER TABLE environmental_scenario_runs DROP COLUMN donation_mode");
    store.migrateEnvironmentalScenario();
    assert.equal(store.getActiveEnvironmentalRun().donationMode, "snapshot");
    assert.equal(store.claimEnvironmentalRequest("old", "2026-10-02T11:00:00Z", "legacy", undefined, "shared", "continuous"), false);
    assert.equal(store.getActiveEnvironmentalRun().donationMode, "snapshot");
    store.activateEnvironmentalRun(runInput("new", "new-request"));
    assert.equal(store.claimEnvironmentalRequest("new", "2026-10-02T11:00:00Z", "legacy", undefined, "shared", "continuous"), true);
    store.migrateEnvironmentalScenario();
    assert.equal(store.getActiveEnvironmentalRun().donationMode, "continuous");
    assert.equal(store.claimEnvironmentalRequest("new", "2026-10-02T12:00:00Z"), false);
    assert.equal(store.getActiveEnvironmentalRun().donationMode, "continuous");
  } finally { store.db.close(); }
});
