import test from "node:test";
import assert from "node:assert/strict";
import {
  StatisticsScheduler,
  buildCleanupPartialErrors,
  buildRegistryEntryDiagnostic,
  cleanupProcessedEventLocations,
  cleanupMalformedEventResources,
  collectEventSourceListings,
  publicStatisticsHealth,
  reconcileMonthlySnapshots,
  resolveStatisticsEventSources,
} from "../src/statisticsScheduler.js";
import { statisticsUrls } from "../src/statisticsPod.js";

test("registry entry diagnostics expose only registry id and aggregate count", () => {
  assert.deepEqual(buildRegistryEntryDiagnostic("project-a", 2), {
    message: "2 registry entries",
    partialError: {
      scope: "registry-entries",
      source: "project-a",
      message: "2 registry entries",
    },
  });
  assert.equal(buildRegistryEntryDiagnostic("project-a", 0), null);
});

test("public statistics health omits account and registry counts", () => {
  const health = publicStatisticsHealth({
    enabled: true,
    ok: true,
    running: false,
    status: "ok",
    lastStartedAt: "2026-07-14T10:00:00.000Z",
    lastCompletedAt: "2026-07-14T10:00:01.000Z",
    lastSuccessAt: "2026-07-14T10:00:01.000Z",
    durationMs: 1000,
    partialErrorCount: 0,
    lastError: null,
    accountCount: 42,
    registryCount: 4,
  });
  assert.equal("accountCount" in health, false);
  assert.equal("registryCount" in health, false);
  assert.equal(JSON.stringify(health).includes("42"), false);
});

test("retention failures become generic partial errors without resource URLs", () => {
  const errors = buildCleanupPartialErrors({
    rawEvents: 2,
    malformedEvents: 1,
    monthlySnapshots: 0,
    stateWrites: 1,
  });
  assert.equal(errors.length, 3);
  assert.ok(errors.every((error) => error.scope === "retention"));
  assert.equal(JSON.stringify(errors).includes("https://"), false);
});

test("retained monthly snapshots are sanitized and failures stay isolated", async () => {
  const base = "https://pod.example/statistics/snapshots/months/";
  const writes = [];
  const removed = [];
  const result = await reconcileMonthlySnapshots({
    resourceUrls: [
      `${base}2026-05.json`,
      `${base}2026-06.json`,
      `${base}2026-07.json`,
      `${base}2026-08.json`,
    ],
    monthsToKeep: ["2026-06", "2026-07", "2026-08"],
    currentMonth: "2026-08",
    fetch: async () => {},
    readSnapshot: async (url) => {
      if (url.endsWith("2026-07.json")) throw new Error("unavailable");
      return {
        schemaVersion: 2,
        downloads: {
          total: 3,
          byType: { dataset_download: 1, dataset_access: 2 },
          datasets: [{
            datasetUrl: "https://data.example/access-only#it",
            total: 2,
            byType: { dataset_access: 2 },
          }],
        },
      };
    },
    writeSnapshot: async (url, _fetch, value) => writes.push({ url, value }),
    removeResource: async (url) => removed.push(url),
  });

  assert.deepEqual(removed, [`${base}2026-05.json`]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].url, `${base}2026-06.json`);
  assert.equal(writes[0].value.schemaVersion, 4);
  assert.equal(writes[0].value.survey.version, "catalog-usability-v1");
  assert.equal(
    writes[0].value.survey.questions.system_comprehensibility.responseCount,
    0
  );
  assert.deepEqual(writes[0].value.downloads.byType, {
    dataset_download: 1,
    semantic_model_download: 0,
  });
  assert.equal(writes[0].value.downloads.total, 1);
  assert.deepEqual(writes[0].value.downloads.datasets, []);
  assert.deepEqual(result, { failures: 1 });
  assert.deepEqual(buildCleanupPartialErrors({ monthlySnapshots: result.failures }), [
    {
      scope: "retention",
      source: "monthly-snapshots",
      message: "Monthly snapshot retention cleanup was incomplete.",
    },
  ]);
});

test("enabled statistics fail closed without exposing invalid configuration", () => {
  const secret = "short-secret";
  const webId = "https://private.example/profile#me";
  const scheduler = new StatisticsScheduler({
    authManager: { runWithServiceFetch: async () => {} },
    statisticsConfig: {
      enabled: true,
      podBaseUrl: "https://private.example/statistics/",
      adminWebIds: [webId],
      hmacSecret: secret,
      registries: [
        { id: "one", label: "One", url: "https://public.example/registry/" },
      ],
      timezone: "Europe/Berlin",
      refreshIntervalMinutes: 15,
    },
    workerIdentity: {
      webId: "https://worker.example/profile#me",
      oidcIssuer: "https://worker.example/",
      clientId: "credential",
      clientSecret: "credential-secret",
    },
  });
  scheduler.start();
  const health = scheduler.getHealth();
  assert.equal(health.ok, false);
  assert.equal(health.status, "misconfigured");
  assert.equal(health.running, false);
  const serialized = JSON.stringify(health);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes(webId), false);
});

test("event source resolution is legacy-compatible and supports migration opt-out", () => {
  const urls = statisticsUrls("https://pod.example/statistics/");
  assert.deepEqual(
    resolveStatisticsEventSources({}, urls).map(
      ({ id, legacy, appendEnabled, optionalMissing }) => ({
        id,
        legacy,
        appendEnabled,
        optionalMissing,
      })
    ),
    [
      {
        id: "legacy",
        legacy: true,
        appendEnabled: true,
        optionalMissing: false,
      },
    ]
  );
  const explicit = [
    {
      id: "test",
      label: "Test",
      url: "https://pod.example/statistics/events/catalog-instances/test/downloads/",
    },
  ];
  assert.deepEqual(
    resolveStatisticsEventSources({ eventSources: explicit }, urls).map(
      ({ id, legacy }) => ({ id, legacy })
    ),
    [
      { id: "test", legacy: false },
      { id: "legacy", legacy: true },
    ]
  );
  assert.deepEqual(
    resolveStatisticsEventSources(
      {
        eventSources: explicit,
        eventSourcesConfigured: true,
        includeLegacyEventSource: false,
      },
      urls
    ).map(({ id, appendEnabled, optionalMissing }) => ({
      id,
      appendEnabled,
      optionalMissing,
    })),
    [
      { id: "test", appendEnabled: true, optionalMissing: false },
      { id: "legacy", appendEnabled: false, optionalMissing: true },
    ]
  );
  assert.deepEqual(
    resolveStatisticsEventSources(
      {
        eventSources: [
          { id: "custom", label: "Custom", url: urls.downloads },
        ],
      },
      urls
    ).map(({ id }) => id),
    ["legacy"]
  );
});

test("event source listing isolates failures and unsafe references per source", async () => {
  const sources = [
    { id: "test", url: "https://pod.example/test/" },
    { id: "dace", url: "https://pod.example/dace/" },
  ];
  const listings = await collectEventSourceListings(
    sources,
    async () => {},
    async (url, _fetch, { onUnsafeResource }) => {
      if (url.endsWith("dace/")) throw new Error("unavailable");
      onUnsafeResource();
      return [`${url}event.ttl`];
    }
  );
  assert.equal(listings[0].available, true);
  assert.equal(listings[0].unsafeReferenceCount, 1);
  assert.deepEqual(Array.from(listings[0].resources), [
    "https://pod.example/test/event.ttl",
  ]);
  assert.equal(listings[1].available, false);
  assert.equal(listings[1].error.message, "unavailable");
});

test("raw retention touches locations only for successfully listed sources", async () => {
  const downloadState = {
    months: {},
    processed: {
      old: {
        occurredAt: "2025-01-01T00:00:00.000Z",
        locations: [
          { sourceId: "test", url: "https://pod.example/test/listed.ttl" },
          { sourceId: "test", url: "https://pod.example/test/gone.ttl" },
          { sourceId: "dace", url: "https://pod.example/dace/preserved.ttl" },
        ],
      },
    },
  };
  const listingsBySource = new Map([
    [
      "test",
      {
        available: true,
        resources: new Set(["https://pod.example/test/listed.ttl"]),
      },
    ],
    ["dace", { available: false, resources: new Set() }],
  ]);
  const removed = [];
  const result = await cleanupProcessedEventLocations({
    downloadState,
    listingsBySource,
    fetch: async () => {},
    cutoff: Date.parse("2026-01-01T00:00:00.000Z"),
    monthsToKeep: ["2025-01"],
    timezone: "UTC",
    removeResource: async (url) => removed.push(url),
  });
  assert.deepEqual(removed, ["https://pod.example/test/listed.ttl"]);
  assert.deepEqual(downloadState.processed.old.locations, [
    { sourceId: "dace", url: "https://pod.example/dace/preserved.ttl" },
  ]);
  assert.deepEqual(downloadState.processed.old.urls, [
    "https://pod.example/dace/preserved.ttl",
  ]);
  assert.deepEqual(result, { changed: true, failures: 0 });
});

test("malformed survey retention is isolated to successfully listed survey sources", async () => {
  const malformedEvents = {
    "https://pod.example/test/survey-responses/old.ttl": {
      firstSeenAt: "2025-01-01T00:00:00.000Z",
      sourceId: "test",
    },
    "https://pod.example/dace/survey-responses/preserved.ttl": {
      firstSeenAt: "2025-01-01T00:00:00.000Z",
      sourceId: "dace",
    },
  };
  const listingsBySource = new Map([
    [
      "test",
      {
        available: true,
        resources: new Set([
          "https://pod.example/test/survey-responses/old.ttl",
        ]),
      },
    ],
    ["dace", { available: false, resources: new Set() }],
  ]);
  const removed = [];
  const result = await cleanupMalformedEventResources({
    malformedEvents,
    listingsBySource,
    fetch: async () => new Response("", { status: 200 }),
    cutoff: Date.parse("2026-01-01T00:00:00.000Z"),
    removeResource: async (url) => removed.push(url),
  });
  assert.deepEqual(removed, [
    "https://pod.example/test/survey-responses/old.ttl",
  ]);
  assert.equal(
    malformedEvents["https://pod.example/test/survey-responses/old.ttl"],
    undefined
  );
  assert.ok(
    malformedEvents[
      "https://pod.example/dace/survey-responses/preserved.ttl"
    ]
  );
  assert.deepEqual(result, { changed: true, failures: 0 });
});

test("event source validation rejects unsafe IDs, Legacy aliases, and Pod escapes", () => {
  const baseConfig = {
    enabled: true,
    podBaseUrl: "https://pod.example/statistics/",
    adminWebIds: ["https://pod.example/admin/profile#me"],
    hmacSecret: "x".repeat(32),
    registries: [
      { id: "registry", label: "Registry", url: "https://pod.example/registry/" },
    ],
    eventSourcesConfigured: true,
    eventSourcesConfigurationValid: true,
    includeLegacyEventSource: false,
    activityResourcePath: "private/statistics/activity.ttl",
    timezone: "Europe/Berlin",
    refreshIntervalMinutes: 15,
  };
  const workerIdentity = {
    webId: "https://pod.example/worker/profile#me",
    oidcIssuer: "https://pod.example/",
    clientId: "credential",
    clientSecret: "credential-secret",
  };
  const schedulerFor = (eventSources) =>
    new StatisticsScheduler({
      authManager: { runWithServiceFetch: async () => {} },
      statisticsConfig: { ...baseConfig, eventSources },
      workerIdentity,
    });
  assert.doesNotThrow(() =>
    schedulerFor([
      {
        id: "test",
        label: "Test",
        url: "https://pod.example/statistics/events/catalog-instances/test/downloads/",
      },
    ]).validateConfiguration()
  );
  for (const source of [
    {
      id: "__proto__",
      label: "Unsafe",
      url: "https://pod.example/statistics/events/unsafe/",
    },
    {
      id: "legacy",
      label: "Reserved",
      url: "https://pod.example/statistics/events/custom/",
    },
    {
      id: "legacy-alias",
      label: "Legacy alias",
      url: "https://pod.example/statistics/events/downloads/",
    },
    {
      id: "other-origin",
      label: "Other",
      url: "https://other.example/statistics/events/downloads/",
    },
    {
      id: "prefix-escape",
      label: "Escape",
      url: "https://pod.example/statistics-escape/events/downloads/",
    },
    {
      id: "state",
      label: "State",
      url: "https://pod.example/statistics/state/downloads/",
    },
    {
      id: "snapshots",
      label: "Snapshots",
      url: "https://pod.example/statistics/snapshots/downloads/",
    },
    {
      id: "test",
      label: "Mismatched ID",
      url: "https://pod.example/statistics/events/catalog-instances/dace/downloads/",
    },
  ]) {
    assert.throws(
      () => schedulerFor([source]).validateConfiguration(),
      /incomplete/,
      source.id
    );
  }
});
