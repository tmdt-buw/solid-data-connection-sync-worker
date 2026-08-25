import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
