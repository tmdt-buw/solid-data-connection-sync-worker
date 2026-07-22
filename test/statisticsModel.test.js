import test from "node:test";
import assert from "node:assert/strict";
import {
  STATISTICS_SCHEMA_VERSION,
  SURVEY_VERSION,
  addDownloadEvent,
  catalogEventFingerprint,
  catalogSummary,
  downloadsSnapshot,
  eventRetentionTime,
  isIngestibleCatalogEventType,
  normalizeDownloadState,
  normalizeMalformedEventState,
  normalizeSurveyState,
  pseudonymizeWebId,
  pruneDownloadState,
  pruneSurveyState,
  rate,
  recordDownloadEvent,
  recordSurveyEvent,
  retainedMonths,
  safeErrorMessage,
  sanitizeStatisticsSnapshotDownloads,
  surveyEventFingerprint,
  surveySnapshot,
} from "../src/statisticsModel.js";

test("WebIDs are represented by stable, versioned HMAC pseudonyms", () => {
  const webId = "https://pod.example/alice/profile/card#me";
  const first = pseudonymizeWebId(webId, "x".repeat(32), "v7");
  const second = pseudonymizeWebId(webId, "x".repeat(32), "v7");
  assert.equal(first, second);
  assert.match(first, /^v7:[a-f0-9]{64}$/);
  assert.equal(first.includes("alice"), false);
  assert.notEqual(first, pseudonymizeWebId(webId, "y".repeat(32), "v7"));
});

test("download aggregation counts only downloads and tombstones retired access events", () => {
  assert.equal(isIngestibleCatalogEventType("dataset_access"), true);
  assert.equal(isIngestibleCatalogEventType("dataset_view"), false);
  const state = normalizeDownloadState({});
  const base = {
    datasetUrl: "https://data.example/dataset#it",
    datasetTitle: "Air quality",
    occurredAt: "2026-07-04T10:00:00.000Z",
  };
  assert.equal(
    addDownloadEvent(
      state,
      {
        ...base,
        eventId: "1",
        eventType: "dataset_download",
        resourceDocumentUrl: "https://stats.example/events/one.ttl",
      },
      "UTC"
    ),
    true
  );
  assert.equal(
    addDownloadEvent(
      state,
      {
        ...base,
        eventId: "1",
        eventType: "dataset_download",
        resourceDocumentUrl: "https://stats.example/events/duplicate.ttl",
      },
      "UTC"
    ),
    false
  );
  assert.equal(
    addDownloadEvent(
      state,
      {
        ...base,
        eventId: "2",
        eventType: "dataset_access",
        resourceDocumentUrl: "https://stats.example/events/access.ttl",
      },
      "UTC"
    ),
    false
  );
  addDownloadEvent(
    state,
    { ...base, eventId: "3", eventType: "semantic_model_download" },
    "UTC"
  );
  const snapshot = downloadsSnapshot(state, ["2026-07"]);
  assert.equal(snapshot.total, 2);
  assert.deepEqual(snapshot.byType, {
    dataset_download: 1,
    semantic_model_download: 1,
  });
  assert.equal(snapshot.datasets[0].total, 2);
  assert.deepEqual(state.processed["2"].locations, [
    { sourceId: "legacy", url: "https://stats.example/events/access.ttl" },
  ]);
  assert.deepEqual(state.months["2026-07"].byType, {
    dataset_download: 1,
    semantic_model_download: 1,
  });
  assert.deepEqual(state.processed["1"].urls, [
    "https://stats.example/events/one.ttl",
    "https://stats.example/events/duplicate.ttl",
  ]);
});

test("download retention keeps an event tombstone until its aggregate month expires", () => {
  const state = normalizeDownloadState({});
  addDownloadEvent(
    state,
    {
      eventId: "old",
      eventType: "dataset_download",
      datasetUrl: "https://data.example/old#it",
      occurredAt: "2024-01-02T00:00:00.000Z",
    },
    "UTC"
  );
  // Simulate successful raw-resource cleanup after 90 days.
  state.processed.old.url = "";
  state.processed.old.urls = [];
  state.processed.old.locations = [];

  pruneDownloadState(state, ["2024-01", "2026-07"], "UTC");
  assert.ok(state.processed.old);
  assert.equal(
    addDownloadEvent(
      state,
      {
        eventId: "old",
        eventType: "dataset_download",
        datasetUrl: "https://data.example/old#it",
        occurredAt: "2024-01-02T00:00:00.000Z",
        resourceDocumentUrl: "https://stats.example/events/replay.ttl",
      },
      "UTC"
    ),
    false
  );
  assert.equal(state.months["2024-01"].total, 1);
  assert.deepEqual(state.processed.old.urls, [
    "https://stats.example/events/replay.ttl",
  ]);

  state.processed.old.url = "";
  state.processed.old.urls = [];
  state.processed.old.locations = [];
  pruneDownloadState(state, ["2026-07"], "UTC");
  assert.deepEqual(state.months, {});
  assert.equal(state.processed.old, undefined);
});

test("schema v4 globally deduplicates event IDs and records every source location", () => {
  assert.equal(STATISTICS_SCHEMA_VERSION, 4);
  const state = normalizeDownloadState({});
  const event = {
    eventId: "123e4567-e89b-42d3-a456-426614174000",
    eventType: "dataset_download",
    datasetUrl: "https://data.example/dataset#it",
    datasetTitle: "Shared dataset",
    registryContext: "registry",
    occurredAt: "2026-07-04T10:00:00.000Z",
  };
  const first = recordDownloadEvent(
    state,
    {
      ...event,
      eventId: event.eventId.toUpperCase(),
      sourceId: "test",
      sourceLabel: "Test",
      resourceDocumentUrl: "https://stats.example/test/one.ttl",
    },
    "UTC"
  );
  const duplicate = recordDownloadEvent(
    state,
    {
      ...event,
      sourceId: "legacy",
      sourceLabel: "Legacy",
      resourceDocumentUrl: "https://stats.example/legacy/one.ttl",
    },
    "UTC"
  );
  assert.equal(first.added, true);
  assert.deepEqual(duplicate, {
    added: false,
    duplicate: true,
    conflict: false,
    fingerprint: catalogEventFingerprint(event),
  });
  assert.equal(state.months["2026-07"].total, 1);
  assert.deepEqual(state.processed[event.eventId].locations, [
    { sourceId: "test", url: "https://stats.example/test/one.ttl" },
    { sourceId: "legacy", url: "https://stats.example/legacy/one.ttl" },
  ]);
  assert.equal(state.processed[event.eventId].sourceId, "test");
  assert.equal(state.processed[event.eventId].fingerprint.length, 64);

  const snapshot = downloadsSnapshot(state, ["2026-07"], [
    { id: "test", label: "Test" },
    { id: "dace", label: "DACE" },
    { id: "legacy", label: "Legacy", legacy: true },
  ]);
  assert.equal(snapshot.total, 1);
  assert.deepEqual(
    snapshot.byCatalogInstance.map(({ id, total }) => ({ id, total })),
    [
      { id: "test", total: 1 },
      { id: "dace", total: 0 },
    ]
  );
});

test("same event ID with a changed payload is fingerprinted as a conflict", () => {
  const state = normalizeDownloadState({});
  const base = {
    eventId: "reused",
    eventType: "dataset_download",
    datasetUrl: "https://data.example/one#it",
    occurredAt: "2026-07-04T10:00:00.000Z",
    sourceId: "test",
    sourceLabel: "Test",
  };
  recordDownloadEvent(state, base, "UTC");
  const conflict = recordDownloadEvent(
    state,
    { ...base, datasetUrl: "https://data.example/two#it", sourceId: "dace" },
    "UTC"
  );
  assert.equal(conflict.conflict, true);
  assert.equal(state.months["2026-07"].total, 1);
  assert.deepEqual(state.processed.reused.conflictFingerprints, [
    conflict.fingerprint,
  ]);
});

test("survey questions aggregate independently by month and catalog instance", () => {
  const state = normalizeSurveyState({});
  const base = {
    surveyVersion: SURVEY_VERSION,
    catalogSurface: "embedded",
    occurredAt: "2026-07-04T10:00:00.000Z",
  };
  const comprehensibility = {
    ...base,
    eventId: "123e4567-e89b-42d3-a456-426614174010",
    questionId: "system_comprehensibility",
    rating: 4,
    sourceId: "test",
    sourceLabel: "Test",
    resourceDocumentUrl: "https://stats.example/test/survey/one.ttl",
  };
  const findability = {
    ...base,
    eventId: "123e4567-e89b-42d3-a456-426614174011",
    questionId: "dataset_findability",
    rating: 3,
    sourceId: "dace",
    sourceLabel: "DACE",
    resourceDocumentUrl: "https://stats.example/dace/survey/two.ttl",
  };
  const comprehensibilityNegative = {
    ...base,
    eventId: "123e4567-e89b-42d3-a456-426614174014",
    questionId: "system_comprehensibility",
    rating: 2,
    sourceId: "dace",
    sourceLabel: "DACE",
    resourceDocumentUrl: "https://stats.example/dace/survey/three.ttl",
  };

  assert.equal(recordSurveyEvent(state, comprehensibility, "UTC").added, true);
  assert.equal(recordSurveyEvent(state, findability, "UTC").added, true);
  assert.equal(
    recordSurveyEvent(state, comprehensibilityNegative, "UTC").added,
    true
  );
  const duplicate = recordSurveyEvent(
    state,
    {
      ...comprehensibility,
      resourceDocumentUrl: "https://stats.example/test/survey/duplicate.ttl",
    },
    "UTC"
  );
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.conflict, false);

  const snapshot = surveySnapshot(state, ["2026-07"], [
    { id: "test", label: "Test" },
    { id: "dace", label: "DACE" },
  ]);
  assert.equal(snapshot.version, SURVEY_VERSION);
  assert.deepEqual(snapshot.questions.system_comprehensibility.ratings, {
    "1": 0,
    "2": 1,
    "3": 0,
    "4": 1,
    "5": 0,
  });
  assert.equal(snapshot.questions.system_comprehensibility.responseCount, 2);
  assert.equal(snapshot.questions.system_comprehensibility.positiveCount, 1);
  assert.equal(snapshot.questions.system_comprehensibility.positiveRate, 0.5);
  assert.equal(snapshot.questions.dataset_findability.responseCount, 1);
  assert.equal(snapshot.questions.dataset_findability.positiveCount, 0);
  assert.equal(snapshot.questions.dataset_findability.positiveRate, 0);
  assert.deepEqual(
    snapshot.questions.system_comprehensibility.byCatalogInstance.map(
      ({ id, responseCount }) => ({ id, responseCount })
    ),
    [
      { id: "test", responseCount: 1 },
      { id: "dace", responseCount: 1 },
    ]
  );
  assert.equal(
    snapshot.questions.dataset_findability.byCatalogInstance[1].responseCount,
    1
  );
  assert.deepEqual(state.processed[comprehensibility.eventId].urls, [
    "https://stats.example/test/survey/one.ttl",
    "https://stats.example/test/survey/duplicate.ttl",
  ]);
});

test("survey event IDs are globally deduplicated and conflicting answers do not increment", () => {
  const state = normalizeSurveyState({});
  const event = {
    eventId: "123e4567-e89b-42d3-a456-426614174012",
    surveyVersion: SURVEY_VERSION,
    question: "dataset_findability",
    rating: 5,
    catalogSurface: "standalone",
    occurredAt: "2026-07-04T10:00:00.000Z",
    sourceId: "test",
  };
  assert.equal(recordSurveyEvent(state, event, "UTC").added, true);
  const conflict = recordSurveyEvent(
    state,
    { ...event, rating: 1, sourceId: "dace" },
    "UTC"
  );
  assert.equal(conflict.conflict, true);
  assert.equal(conflict.fingerprint, surveyEventFingerprint({ ...event, rating: 1 }));
  const snapshot = surveySnapshot(state, ["2026-07"]);
  assert.equal(snapshot.questions.dataset_findability.responseCount, 1);
  assert.equal(snapshot.questions.dataset_findability.positiveCount, 1);
});

test("survey retention keeps URL-free tombstones until the aggregate month expires", () => {
  const state = normalizeSurveyState({});
  const event = {
    eventId: "123e4567-e89b-42d3-a456-426614174013",
    surveyVersion: SURVEY_VERSION,
    question: "system_comprehensibility",
    rating: 4,
    catalogSurface: "embedded",
    occurredAt: "2025-01-02T00:00:00.000Z",
  };
  recordSurveyEvent(state, event, "UTC");
  state.processed[event.eventId].locations = [];
  state.processed[event.eventId].urls = [];
  state.processed[event.eventId].url = "";

  pruneSurveyState(state, ["2025-01", "2026-07"], "UTC");
  assert.ok(state.processed[event.eventId]);
  assert.equal(recordSurveyEvent(state, event, "UTC").added, false);
  assert.equal(
    surveySnapshot(state, ["2025-01"]).questions.system_comprehensibility
      .responseCount,
    1
  );

  pruneSurveyState(state, ["2026-07"], "UTC");
  assert.equal(state.processed[event.eventId], undefined);
  assert.equal(state.months["2025-01"], undefined);
});

test("source buckets remain safe for prototype-like IDs in migrated state", () => {
  const state = normalizeDownloadState({});
  recordDownloadEvent(
    state,
    {
      eventId: "123e4567-e89b-42d3-a456-426614174001",
      eventType: "dataset_download",
      datasetUrl: "https://data.example/safe#it",
      occurredAt: "2026-07-04T10:00:00.000Z",
      sourceId: "__proto__",
      sourceLabel: "Unsafe input",
    },
    "UTC"
  );
  assert.equal(
    state.months["2026-07"].byCatalogInstance.__proto__.total,
    1
  );
  assert.equal({}.total, undefined);
});

test("schema-v1 download state migrates retained aggregates to Legacy", () => {
  const migrated = normalizeDownloadState({
    months: {
      "2026-06": {
        total: 2,
        byType: { dataset_download: 2 },
        datasets: {
          "https://data.example/old#it": {
            datasetUrl: "https://data.example/old#it",
            title: "Old",
            total: 2,
            byType: { dataset_download: 2 },
          },
        },
      },
    },
    processed: {
      old: {
        url: "https://stats.example/events/old.ttl",
        occurredAt: "2026-06-01T00:00:00.000Z",
      },
    },
  });
  assert.equal(
    migrated.months["2026-06"].byCatalogInstance.legacy.total,
    2
  );
  assert.deepEqual(migrated.processed.old.locations, [
    {
      sourceId: "legacy",
      url: "https://stats.example/events/old.ttl",
    },
  ]);
  assert.equal(migrated.processed.old.fingerprint, "");
  const snapshot = downloadsSnapshot(migrated, ["2026-06"]);
  assert.equal(snapshot.byCatalogInstance[0].id, "legacy");
  assert.equal(snapshot.byCatalogInstance[0].total, 2);
});

test("schema-v2 state migration removes retired access counts and access-only datasets", () => {
  const migrated = normalizeDownloadState({
    months: {
      "2026-07": {
        total: 9,
        byType: {
          dataset_download: 2,
          dataset_access: 6,
          semantic_model_download: 1,
        },
        datasets: {
          "https://data.example/kept#it": {
            datasetUrl: "https://data.example/kept#it",
            title: "Kept",
            total: 4,
            byType: {
              dataset_download: 2,
              dataset_access: 1,
              semantic_model_download: 1,
            },
          },
          "https://data.example/access-only#it": {
            datasetUrl: "https://data.example/access-only#it",
            title: "Access only",
            total: 5,
            byType: { dataset_access: 5 },
          },
        },
        byCatalogInstance: {
          test: {
            id: "test",
            label: "Test",
            total: 9,
            byType: {
              dataset_download: 2,
              dataset_access: 6,
              semantic_model_download: 1,
            },
          },
        },
      },
    },
  });

  const bucket = migrated.months["2026-07"];
  assert.equal(bucket.total, 3);
  assert.deepEqual(bucket.byType, {
    dataset_download: 2,
    semantic_model_download: 1,
  });
  assert.deepEqual(Object.keys(bucket.datasets), [
    "https://data.example/kept#it",
  ]);
  assert.equal(bucket.datasets["https://data.example/kept#it"].total, 3);
  assert.equal(bucket.byCatalogInstance.test.total, 3);

  const snapshot = downloadsSnapshot(migrated, ["2026-07"]);
  assert.equal(snapshot.total, 3);
  assert.equal(snapshot.datasets.length, 1);
  assert.equal("dataset_access" in snapshot.byType, false);
  assert.equal("dataset_access" in snapshot.byCatalogInstance[0].byType, false);
});

test("snapshot generation strips retired fields from unnormalized buckets", () => {
  const snapshot = downloadsSnapshot(
    {
      months: {
        "2026-07": {
          total: 3,
          byType: { dataset_download: 1, dataset_access: 2 },
          datasets: {
            "https://data.example/access-only#it": {
              datasetUrl: "https://data.example/access-only#it",
              total: 2,
              byType: { dataset_access: 2 },
            },
          },
          byCatalogInstance: {
            test: {
              id: "test",
              label: "Test",
              total: 3,
              byType: { dataset_download: 1, dataset_access: 2 },
            },
          },
        },
      },
      processed: {},
    },
    ["2026-07"],
    [{ id: "test", label: "Test" }]
  );

  assert.equal(snapshot.total, 1);
  assert.equal(snapshot.monthly[0].total, 1);
  assert.equal(snapshot.byCatalogInstance[0].total, 1);
  assert.deepEqual(snapshot.datasets, []);
  assert.equal(JSON.stringify(snapshot).includes("dataset_access"), false);
});

test("retained snapshot sanitization removes access clicks at every aggregate level", () => {
  const legacyCounters = {
    total: 8,
    byType: {
      dataset_download: 4,
      dataset_access: 3,
      semantic_model_download: 1,
    },
  };
  const { snapshot, changed } = sanitizeStatisticsSnapshotDownloads({
    schemaVersion: 2,
    downloads: {
      ...legacyCounters,
      monthly: [{ month: "2026-06", ...legacyCounters }],
      datasets: [
        {
          datasetUrl: "https://data.example/kept#it",
          title: "Kept",
          ...legacyCounters,
        },
        {
          datasetUrl: "https://data.example/access-only#it",
          title: "Access only",
          total: 3,
          byType: { dataset_access: 3 },
        },
      ],
      byCatalogInstance: [
        {
          id: "test",
          label: "Test",
          ...legacyCounters,
          datasets: [{
            datasetUrl: "https://data.example/kept#it",
            ...legacyCounters,
          }],
          monthly: [{ month: "2026-06", ...legacyCounters }],
        },
      ],
    },
  });

  assert.equal(changed, true);
  assert.equal(snapshot.schemaVersion, 4);
  assert.equal(snapshot.survey.version, SURVEY_VERSION);
  assert.equal(
    snapshot.survey.questions.system_comprehensibility.responseCount,
    0
  );
  assert.equal(snapshot.survey.questions.dataset_findability.responseCount, 0);
  assert.equal(snapshot.downloads.total, 5);
  assert.deepEqual(snapshot.downloads.byType, {
    dataset_download: 4,
    semantic_model_download: 1,
  });
  assert.equal(snapshot.downloads.monthly[0].total, 5);
  assert.equal(snapshot.downloads.datasets.length, 1);
  assert.equal(snapshot.downloads.datasets[0].total, 5);
  assert.equal(snapshot.downloads.byCatalogInstance[0].total, 5);
  assert.equal(snapshot.downloads.byCatalogInstance[0].monthly[0].total, 5);
  assert.equal(
    JSON.stringify(snapshot.downloads).includes("dataset_access"),
    false
  );
});

test("catalog quality uses 12 equal dataset fields and separate series fields", () => {
  const completeDataset = {
    kind: "dataset",
    semanticModel: true,
    fields: Object.fromEntries(
      [
        "identifier",
        "title",
        "description",
        "issued",
        "modified",
        "publisher",
        "creator",
        "contactPoint",
        "accessRights",
        "theme",
        "distributionUrl",
        "mediaType",
      ].map((key) => [key, true])
    ),
  };
  const emptyDataset = { kind: "dataset", semanticModel: false, fields: {} };
  const series = {
    kind: "series",
    fields: { identifier: true, title: true, seriesMember: true },
  };
  const summary = catalogSummary([completeDataset, emptyDataset, series]);
  assert.equal(summary.datasets.count, 2);
  assert.equal(summary.datasets.semanticModelRate, 0.5);
  assert.equal(summary.datasets.quality.totalFields, 24);
  assert.equal(summary.datasets.quality.score, 0.5);
  assert.equal(summary.series.count, 1);
  assert.equal(summary.series.quality.totalFields, 10);
  assert.equal(summary.series.quality.filledFields, 3);
});

test("month history is bounded and rates are safe for empty populations", () => {
  assert.deepEqual(retainedMonths("2026-02", 3), ["2025-12", "2026-01", "2026-02"]);
  assert.equal(rate(0, 0), 0);
  assert.equal(rate(1, 3), 0.3333);
});

test("member-related errors redact raw and encoded Pod URLs", () => {
  const pod = "https://pod.example/alice/";
  const message = safeErrorMessage(
    new Error(`Fetch ${pod} failed; encoded=${encodeURIComponent(pod)}`),
    [pod]
  );
  assert.equal(message.includes("alice"), false);
  assert.equal(message.includes("pod.example"), false);
});

test("malformed events retain firstSeen and use it when Last-Modified is absent", () => {
  const now = new Date("2026-07-14T12:00:00.000Z");
  const state = normalizeMalformedEventState(
    {
      "https://stats.example/events/malformed.ttl": { firstSeenAt: "invalid" },
      "https://stats.example/events/known.ttl": {
        firstSeenAt: "2026-06-01T00:00:00.000Z",
      },
    },
    now
  );
  assert.equal(
    state["https://stats.example/events/malformed.ttl"].firstSeenAt,
    now.toISOString()
  );
  assert.equal(
    eventRetentionTime(
      state["https://stats.example/events/known.ttl"].firstSeenAt,
      ""
    ),
    Date.parse("2026-06-01T00:00:00.000Z")
  );
  assert.equal(
    eventRetentionTime(
      state["https://stats.example/events/known.ttl"].firstSeenAt,
      "2026-06-20T00:00:00.000Z"
    ),
    Date.parse("2026-06-20T00:00:00.000Z")
  );
});
