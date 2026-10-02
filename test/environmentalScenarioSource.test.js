import test from "node:test";
import assert from "node:assert/strict";
import {
  buildEnvironmentalAccessRequest,
  parseEnvironmentalMarker,
} from "../src/environmentalScenarioSource.js";

const RUN_ID = "123e4567-e89b-42d3-a456-426614174000";
const PREFIX = "https://pod.example/laura/solid-tours/runs/";

const marker = {
  schemaVersion: 1,
  source: "solid-tours",
  status: "published",
  scenarioRunId: RUN_ID,
  datasetIdentifier: `solid-tours-activity-${RUN_ID}`,
  catalogDatasetUrl: "https://pod.example/catalog/activity.ttl#it",
  distributionUrl: `${PREFIX}${RUN_ID}/activity.geojson`,
  publishedAt: "2026-08-20T12:00:00.000Z",
};

test("marker parser enforces the configured per-run activity URL", () => {
  assert.deepEqual(parseEnvironmentalMarker(JSON.stringify(marker), {
    dataUrlPrefix: PREFIX,
  }), {
    status: "published",
    donationMode: "snapshot",
    scenarioRunId: RUN_ID,
    publishedAt: marker.publishedAt,
    datasetIdentifier: marker.datasetIdentifier,
    catalogDatasetUrl: marker.catalogDatasetUrl,
    distributionUrl: marker.distributionUrl,
  });

  for (const distributionUrl of [
    "https://other.example/activity.geojson",
    `${PREFIX}../private/activity.geojson`,
    `${PREFIX}${RUN_ID}/tour.geojson`,
    `${PREFIX}${RUN_ID}/activity.geojson?raw=true`,
  ]) {
    assert.throws(
      () =>
        parseEnvironmentalMarker(
          JSON.stringify({ ...marker, distributionUrl }),
          { dataUrlPrefix: PREFIX }
        ),
      /invalid/i
    );
  }

  assert.throws(
    () =>
      parseEnvironmentalMarker(
        JSON.stringify({ ...marker, catalogDatasetUrl: undefined }),
        { dataUrlPrefix: PREFIX }
      ),
    /invalid/i
  );

  const nonV4 = "123e4567-e89b-12d3-a456-426614174000";
  assert.throws(
    () =>
      parseEnvironmentalMarker(
        JSON.stringify({
          ...marker,
          scenarioRunId: nonV4,
          datasetIdentifier: `solid-tours-activity-${nonV4}`,
          distributionUrl: `${PREFIX}${nonV4}/activity.geojson`,
        }),
        { dataUrlPrefix: PREFIX }
      ),
    /invalid/i
  );
});

test("marker parser accepts reset and occurredAt compatibility", () => {
  assert.deepEqual(
    parseEnvironmentalMarker(
      JSON.stringify({
        schemaVersion: 1,
        source: "solid-tours",
        status: "reset",
        scenarioRunId: "00000000-0000-4000-8000-000000000001",
        occurredAt: "2026-08-20T12:00:00.000Z",
      }),
      { dataUrlPrefix: PREFIX }
    ),
    {
      status: "reset",
      scenarioRunId: "00000000-0000-4000-8000-000000000001",
      publishedAt: "2026-08-20T12:00:00.000Z",
    }
  );
});

test("access request identifies Environmental Monitoring and requests read only", () => {
  const parsedMarker = parseEnvironmentalMarker(JSON.stringify(marker), {
    dataUrlPrefix: PREFIX,
  });
  const turtle = buildEnvironmentalAccessRequest({
    marker: parsedMarker,
    requestId: "00000000-0000-4000-8000-000000000002",
    workerWebId: "https://pod.example/worker/profile/card#me",
    createdAt: "2026-08-20T12:01:00.000Z",
    dataspaceIds: ["test2", "test", "test"],
  });

  assert.match(turtle, /sdm:applicationName "Environmental Monitoring"/);
  assert.match(turtle, /sdm:requestedMode acl:Read/);
  assert.match(turtle, /sdm:purpose "completed-route-public-display"/);
  assert.match(turtle, /sdm:dataCategory "route-and-derived-activity-summary"/);
  assert.match(turtle, /sdm:outputVisibility "public"/);
  assert.match(turtle, /sdm:datasetTitle "Completed City Tours activities"/);
  assert.match(turtle, /can become publicly visible after one WebID approves access/);
  assert.match(turtle, /Direct identifiers are omitted/);
  assert.match(turtle, /may describe a single person's contribution/);
  assert.match(turtle, /sdm:catalogDatasetUrl/);
  assert.equal((turtle.match(/sdm:dataspaceId/g) || []).length, 2);
  assert.match(turtle, /sdm:dataspaceId "test"/);
  assert.match(turtle, /sdm:dataspaceId "test2"/);
  assert.equal(/acl:(?:Write|Append|Control)/.test(turtle), false);
  assert.equal(turtle.includes("requesterEmail"), false);
});

test("shared request uses the agreed public-display copy without deployment details", () => {
  const turtle = buildEnvironmentalAccessRequest({
    marker,
    requestId: "00000000-0000-4000-8000-000000000003",
    workerWebId: "https://pod.example/worker/profile/card#me",
    createdAt: "2026-09-05T10:00:00.000Z",
    publicationScope: "shared",
    dataspaceIds: ["test"],
  });
  assert.match(turtle, /sdm:publicationScope "shared"/);
  assert.match(turtle, /sdm:purpose "completed-route-shared-public-display"/);
  assert.match(turtle, /With your consent.*display them publicly/);
  assert.match(turtle, /source data in your Pod remains protected/);
  assert.match(turtle, /Direct identifiers are omitted/);
  assert.doesNotMatch(turtle, /instances|localhost|acl:(?:Write|Append|Control)/i);
});

test("access request copy reflects a configured higher contributor minimum", () => {
  const parsedMarker = parseEnvironmentalMarker(JSON.stringify(marker), {
    dataUrlPrefix: PREFIX,
  });
  const turtle = buildEnvironmentalAccessRequest({
    marker: parsedMarker,
    requestId: "00000000-0000-4000-8000-000000000003",
    workerWebId: "https://pod.example/worker/profile/card#me",
    createdAt: "2026-08-20T12:01:00.000Z",
    dataspaceIds: ["test"],
    minDonorsPerRoute: 2,
  });

  assert.match(turtle, /at least 2 different WebIDs/);
  assert.match(turtle, /same minimum/);
  assert.match(turtle, /Direct identifiers are omitted/);
});
