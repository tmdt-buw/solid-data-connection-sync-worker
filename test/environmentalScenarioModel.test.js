import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateEnvironmentalContributions,
  aggregateGeometryRevision,
  canonicalizeEnvironmentalTrack,
  haversineMeters,
  limitPublicEnvironmentalRoutes,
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

test("continuous donations include the 101st activity within the same geometry and byte budgets", () => {
  const feature = bulkBundle().features[0];
  const bundle = bulkBundle(Array.from({ length: 101 }, () => feature), { donationMode: "continuous" });
  assert.equal(parseEnvironmentalScenarioBundle(JSON.stringify(bundle), {scenarioRunId: RUN_ID}).activities.length, 101);
  assert.throws(() => parseEnvironmentalScenarioBundle(JSON.stringify(bundle), {scenarioRunId: RUN_ID, maxBytes: 100}), /invalid/i);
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

test("one distinct donor publishes a direction-independent sanitized route", () => {
  const forward = parseEnvironmentalScenarioBundle(
    JSON.stringify(walkingBundle()),
    { scenarioRunId: RUN_ID }
  ).activities[0];
  const reversedBundle = walkingBundle();
  reversedBundle.geometry.coordinates = reversedBundle.geometry.coordinates.map(
    (line) => [...line].reverse()
  );
  const reversed = parseEnvironmentalScenarioBundle(
    JSON.stringify(reversedBundle),
    { scenarioRunId: RUN_ID }
  ).activities[0];

  assert.equal(
    canonicalizeEnvironmentalTrack(forward.track).routeKey,
    canonicalizeEnvironmentalTrack(reversed.track).routeKey
  );
  const singleDonorRoutes = aggregateEnvironmentalContributions(
    [{ contributorKey: "donor-a", activities: [forward, forward] }]
  );
  assert.equal(singleDonorRoutes.length, 1);
  assert.equal(singleDonorRoutes[0].aggregate.contributorCount, 1);
  assert.equal(singleDonorRoutes[0].aggregate.activityCount, 2);
  assert.equal(singleDonorRoutes[0].aggregate.walking.activityCount, 2);
  assert.deepEqual(
    aggregateEnvironmentalContributions(
      [{ contributorKey: "donor-a", activities: [forward, forward] }],
      { minDonorsPerRoute: 2 }
    ),
    [],
    "deployments may still opt into a higher contributor minimum"
  );

  const routes = aggregateEnvironmentalContributions(
    [
      { contributorKey: "donor-a", activities: [forward, forward] },
      { contributorKey: "donor-b", activities: [reversed] },
    ]
  );
  assert.equal(routes.length, 1);
  assert.equal(routes[0].aggregate.contributorCount, 2);
  assert.equal(routes[0].aggregate.activityCount, 3);
  assert.equal(routes[0].aggregate.walking.activityCount, 3);
  assert.equal(routes[0].aggregate.walking.averageEstimatedSteps, 3000);
  assert.equal(routes[0].aggregate.cycling, null);
  assert.equal(routes[0].track.coordinates[0][0][0] <= routes[0].track.coordinates[0][1][0], true);
  assert.equal(aggregateGeometryRevision(routes).length, 64);
  const serialized = JSON.stringify(routes);
  assert.equal(serialized.includes("donor-a"), false);
  assert.equal(serialized.includes("completedDate"), false);
  assert.equal(serialized.includes("scenarioRunId"), false);
  assert.equal(serialized.includes("pod.example"), false);
});

test("one donor exposes walking pace and cycling speed separately", () => {
  const walking = parseEnvironmentalScenarioBundle(
    JSON.stringify(walkingBundle()),
    { scenarioRunId: RUN_ID }
  ).activities[0];
  const distanceMeters = walking.distanceMeters;
  const activeMinutes = 10;
  const cyclingBundle = walkingBundle({
    activityType: "cycling",
    activitySummary: {
      distanceMeters,
      activeMinutes,
      durationSource: "default-speed",
      derivationModel: "solid-tours-demo-v1",
      averageSpeedKmh: (distanceMeters / 1000) / (activeMinutes / 60),
    },
  });
  const cycling = parseEnvironmentalScenarioBundle(
    JSON.stringify(cyclingBundle),
    { scenarioRunId: RUN_ID }
  ).activities[0];
  const [route] = aggregateEnvironmentalContributions(
    [{ contributorKey: "donor-a", activities: [walking, cycling] }]
  );
  assert.equal(route.aggregate.contributorCount, 1);
  assert.equal(route.aggregate.walking.activityCount, 1);
  assert.equal(route.aggregate.walking.averagePace.unit, "min/km");
  assert.equal(route.aggregate.cycling.activityCount, 1);
  assert.equal(route.aggregate.cycling.averageSpeed.unit, "km/h");
});

test("higher configured minima still apply independently by activity type", () => {
  const walking = parseEnvironmentalScenarioBundle(
    JSON.stringify(walkingBundle()),
    { scenarioRunId: RUN_ID }
  ).activities[0];
  const distanceMeters = walking.distanceMeters;
  const activeMinutes = 10;
  const cycling = parseEnvironmentalScenarioBundle(
    JSON.stringify(
      walkingBundle({
        activityType: "cycling",
        activitySummary: {
          distanceMeters,
          activeMinutes,
          durationSource: "default-speed",
          derivationModel: "solid-tours-demo-v1",
          averageSpeedKmh: (distanceMeters / 1000) / (activeMinutes / 60),
        },
      })
    ),
    { scenarioRunId: RUN_ID }
  ).activities[0];

  const [mixedRoute] = aggregateEnvironmentalContributions(
    [
      { contributorKey: "hannah-webid", activities: [walking] },
      { contributorKey: "user-b-webid", activities: [cycling] },
    ],
    { minDonorsPerRoute: 2 }
  );
  assert.equal(mixedRoute.aggregate.contributorCount, 2);
  assert.equal(mixedRoute.aggregate.activityCount, 2);
  assert.equal(mixedRoute.aggregate.walking, null);
  assert.equal(mixedRoute.aggregate.cycling, null);
  assert.equal(mixedRoute.aggregate.distanceKm, 2.3);

  const [visibleCycling] = aggregateEnvironmentalContributions(
    [
      { contributorKey: "walker", activities: [walking] },
      { contributorKey: "cyclist-a", activities: [cycling] },
      { contributorKey: "cyclist-b", activities: [cycling] },
    ],
    { minDonorsPerRoute: 2 }
  );
  assert.equal(visibleCycling.aggregate.contributorCount, 3);
  assert.equal(visibleCycling.aggregate.activityCount, 3);
  assert.equal(visibleCycling.aggregate.walking, null);
  assert.equal(visibleCycling.aggregate.cycling.activityCount, 2);
});

test("public route output is deterministic and bounded to 100 routes and 20,000 coordinates", () => {
  const routes = Array.from({ length: 105 }, (_, index) => ({
    routeKey: `route-${String(index).padStart(3, "0")}`,
    track: {
      type: "MultiLineString",
      coordinates: [
        Array.from({ length: 200 }, (__, coordinate) => [coordinate, index]),
      ],
    },
    aggregate: { activityCount: 3 },
  })).reverse();
  const limited = limitPublicEnvironmentalRoutes(routes);
  assert.equal(limited.length, 100);
  assert.equal(limited[0].routeKey, "route-000");
  assert.equal(limited.at(-1).routeKey, "route-099");
  assert.equal(
    limited.reduce(
      (total, route) => total + route.track.coordinates[0].length,
      0
    ),
    20_000
  );
  assert.deepEqual(
    limitPublicEnvironmentalRoutes([...routes].reverse()),
    limited,
    "selection must not depend on fetch completion order"
  );
});

test("public route output skips a whole geometry instead of truncating its route key", () => {
  const tooLarge = {
    routeKey: "a-too-large",
    track: {
      type: "MultiLineString",
      coordinates: [Array.from({ length: 20_001 }, (_, index) => [index, 0])],
    },
  };
  const small = {
    routeKey: "b-small",
    track: {
      type: "MultiLineString",
      coordinates: [[[0, 0], [1, 1]]],
    },
  };
  assert.deepEqual(limitPublicEnvironmentalRoutes([small, tooLarge]), [small]);
});
