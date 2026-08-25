import test from "node:test";
import assert from "node:assert/strict";
import {
  haversineMeters,
  parseEnvironmentalScenarioBundle,
} from "../src/environmentalScenarioModel.js";

const RUN_ID = "123e4567-e89b-42d3-a456-426614174000";

function walkingBundle(overrides = {}) {
  const longitude = (2250 / 6_371_000) * (180 / Math.PI);
  const coordinates = [[[0, 0], [longitude, 0]]];
  const calculated = haversineMeters([0, 0], [Number(longitude.toFixed(6)), 0]);
  const activeMinutes = 30;
  return {
    type: "Feature",
    geometry: { type: "MultiLineString", coordinates },
    properties: {
      schemaVersion: "2.0",
      source: "solid-tours",
      scenarioRunId: RUN_ID,
      activityType: "walking",
      completedDate: "2026-08-20",
      privateTitle: "must not leave the worker",
      activitySummary: {
        distanceMeters: calculated,
        activeMinutes,
        durationSource: "default-speed",
        derivationModel: "solid-tours-demo-v1",
        averagePaceMinutesPerKm: activeMinutes / (calculated / 1000),
        estimatedSteps: Math.round(calculated / 0.75 / 100) * 100,
      },
      ...overrides,
    },
  };
}

function bulkBundle(features = null, propertyOverrides = {}) {
  const first = walkingBundle();
  const walking = {
    type: "Feature",
    geometry: first.geometry,
    properties: {
      activityType: first.properties.activityType,
      completedDate: first.properties.completedDate,
      activitySummary: first.properties.activitySummary,
      privateTitle: "must not leave the worker",
    },
  };
  const cyclingDistance = haversineMeters([0, 0], [0.01, 0]);
  const cycling = {
    type: "Feature",
    geometry: {
      type: "MultiLineString",
      coordinates: [[[0, 0], [0.01, 0]]],
    },
    properties: {
      activityType: "cycling",
      completedDate: "2026-08-21",
      activitySummary: {
        distanceMeters: cyclingDistance,
        activeMinutes: 5,
        durationSource: "gpx",
        derivationModel: "solid-tours-demo-v1",
        averageSpeedKmh: (cyclingDistance / 1000) / (5 / 60),
      },
    },
  };
  const resolvedFeatures = features || [walking, cycling];
  return {
    type: "FeatureCollection",
    properties: {
      schemaVersion: "3.0",
      source: "solid-tours",
      scenarioRunId: RUN_ID,
      donationScope: "all-completed-activities",
      activityCount: resolvedFeatures.length,
      ...propertyOverrides,
    },
    features: resolvedFeatures,
  };
}

test("walking scenario exposes a sanitized track and derived summary", () => {
  const parsed = parseEnvironmentalScenarioBundle(
    JSON.stringify(walkingBundle()),
    { scenarioRunId: RUN_ID }
  );

  assert.equal(parsed.track.type, "MultiLineString");
  assert.equal(parsed.activitySummary.activityType, "walking");
  assert.equal(parsed.activitySummary.distanceKm, 2.3);
  assert.equal(parsed.activitySummary.activeMinutes, 30);
  assert.equal(parsed.activitySummary.pace.unit, "min/km");
  assert.equal(parsed.activitySummary.estimatedSteps, 3000);
  assert.equal(parsed.activitySummary.notice, "derived-not-measured");
  assert.equal(JSON.stringify(parsed).includes("privateTitle"), false);
  assert.equal(parsed.activities.length, 1);
  assert.deepEqual(parsed.activities[0].track, parsed.track);
});

test("bulk scenario exposes every activity while keeping the legacy first-item alias", () => {
  const parsed = parseEnvironmentalScenarioBundle(JSON.stringify(bulkBundle()), {
    scenarioRunId: RUN_ID,
  });

  assert.equal(parsed.activities.length, 2);
  assert.equal(parsed.activities[0].activitySummary.activityType, "walking");
  assert.equal(parsed.activities[1].activitySummary.activityType, "cycling");
  assert.equal(parsed.activities[1].activitySummary.pace.unit, "km/h");
  assert.deepEqual(parsed.track, parsed.activities[0].track);
  assert.deepEqual(parsed.activitySummary, parsed.activities[0].activitySummary);
  assert.equal(JSON.stringify(parsed).includes("privateTitle"), false);
});

test("bulk scenario rejects mismatched counts, empty donations, and more than 100 activities", () => {
  assert.throws(
    () =>
      parseEnvironmentalScenarioBundle(
        JSON.stringify(bulkBundle(null, { activityCount: 1 })),
        { scenarioRunId: RUN_ID }
      ),
    /invalid/i
  );
  assert.throws(
    () =>
      parseEnvironmentalScenarioBundle(JSON.stringify(bulkBundle([])), {
        scenarioRunId: RUN_ID,
      }),
    /invalid/i
  );

  const feature = bulkBundle().features[0];
  assert.throws(
    () =>
      parseEnvironmentalScenarioBundle(
        JSON.stringify(bulkBundle(Array.from({ length: 101 }, () => feature))),
        { scenarioRunId: RUN_ID }
      ),
    /invalid/i
  );
});

test("distance calculation does not connect MultiLineString segment gaps", () => {
  const segments = [
    [[0, 0], [0.01, 0]],
    [[1, 0], [1.01, 0]],
  ];
  const distanceMeters =
    haversineMeters(segments[0][0], segments[0][1]) +
    haversineMeters(segments[1][0], segments[1][1]);
  const activeMinutes = 10;
  const bundle = walkingBundle({
    activityType: "cycling",
    activitySummary: {
      distanceMeters,
      activeMinutes,
      durationSource: "gpx",
      derivationModel: "solid-tours-demo-v1",
      averageSpeedKmh: (distanceMeters / 1000) / (activeMinutes / 60),
    },
  });
  bundle.geometry.coordinates = segments;

  const parsed = parseEnvironmentalScenarioBundle(JSON.stringify(bundle), {
    scenarioRunId: RUN_ID,
  });
  assert.ok(parsed.activitySummary.distanceKm < 3);
  assert.equal(parsed.activitySummary.pace.unit, "km/h");
  assert.equal("estimatedSteps" in parsed.activitySummary, false);
});

test("scenario validation rejects mismatched distance and run IDs", () => {
  const distanceMismatch = walkingBundle();
  distanceMismatch.properties.activitySummary.distanceMeters = 100_000;
  assert.throws(
    () =>
      parseEnvironmentalScenarioBundle(JSON.stringify(distanceMismatch), {
        scenarioRunId: RUN_ID,
      }),
    /invalid/i
  );

  assert.throws(
    () =>
      parseEnvironmentalScenarioBundle(JSON.stringify(walkingBundle()), {
        scenarioRunId: "00000000-0000-4000-8000-000000000000",
      }),
    /invalid/i
  );
});

test("scenario validation rejects invalid duration provenance and oversized input", () => {
  const invalidSource = walkingBundle();
  invalidSource.properties.activitySummary.durationSource = "guessed";
  assert.throws(
    () =>
      parseEnvironmentalScenarioBundle(JSON.stringify(invalidSource), {
        scenarioRunId: RUN_ID,
      }),
    /invalid/i
  );

  assert.throws(
    () =>
      parseEnvironmentalScenarioBundle(JSON.stringify(walkingBundle()), {
        scenarioRunId: RUN_ID,
        maxBytes: 10,
      }),
    /invalid/i
  );
});
