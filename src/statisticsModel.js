import { createHash, createHmac } from "node:crypto";

export const STATISTICS_SCHEMA_VERSION = 4;
export const EVENT_TYPES = [
  "dataset_download",
  "semantic_model_download",
];
export const RETIRED_EVENT_TYPES = ["dataset_access"];
export const SURVEY_VERSION = "catalog-usability-v1";
export const SURVEY_QUESTIONS = [
  "system_comprehensibility",
  "dataset_findability",
];
export const SURVEY_SURFACES = ["embedded", "standalone"];
const SURVEY_RATINGS = [1, 2, 3, 4, 5];

export const DATASET_QUALITY_FIELDS = [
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
];

export const SERIES_QUALITY_FIELDS = [
  "identifier",
  "title",
  "description",
  "issued",
  "modified",
  "publisher",
  "creator",
  "contactPoint",
  "theme",
  "seriesMember",
];

const zeroByType = () => Object.fromEntries(EVENT_TYPES.map((type) => [type, 0]));
const totalByType = (byType = {}) =>
  EVENT_TYPES.reduce(
    (total, type) => total + Math.max(0, Number(byType?.[type]) || 0),
    0
  );

export const isIngestibleCatalogEventType = (value) =>
  EVENT_TYPES.includes(value) || RETIRED_EVENT_TYPES.includes(value);

export function monthInTimezone(value = new Date(), timezone = "Europe/Berlin") {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
    }).formatToParts(date);
    const year = parts.find((part) => part.type === "year")?.value;
    const month = parts.find((part) => part.type === "month")?.value;
    return year && month ? `${year}-${month}` : "";
  } catch {
    return date.toISOString().slice(0, 7);
  }
}

export function retainedMonths(currentMonth, count) {
  const match = /^(\d{4})-(\d{2})$/.exec(currentMonth || "");
  if (!match) return [];
  const cursor = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
  const months = [];
  for (let offset = 0; offset < count; offset += 1) {
    const value = new Date(
      Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() - offset, 1)
    );
    months.push(value.toISOString().slice(0, 7));
  }
  return months.reverse();
}

export function pseudonymizeWebId(webId, secret, version = "v1") {
  if (!webId || !secret) throw new Error("A WebID and HMAC secret are required.");
  const digest = createHmac("sha256", secret).update(String(webId)).digest("hex");
  return `${version}:${digest}`;
}

export function rate(numerator, denominator) {
  if (!denominator) return 0;
  return Number((numerator / denominator).toFixed(4));
}

export function qualitySummary(items, fields) {
  const fieldStats = fields.map((key) => {
    const filled = items.reduce(
      (count, item) => count + (item?.fields?.[key] ? 1 : 0),
      0
    );
    return { key, filled, total: items.length, rate: rate(filled, items.length) };
  });
  const filledFields = fieldStats.reduce((sum, field) => sum + field.filled, 0);
  const totalFields = items.length * fields.length;
  return {
    score: rate(filledFields, totalFields),
    filledFields,
    totalFields,
    fields: fieldStats,
  };
}

export function catalogSummary(items = []) {
  const datasets = items.filter((item) => item.kind !== "series");
  const series = items.filter((item) => item.kind === "series");
  const semanticModelCount = datasets.filter((item) => item.semanticModel).length;
  return {
    datasets: {
      count: datasets.length,
      semanticModelCount,
      semanticModelRate: rate(semanticModelCount, datasets.length),
      quality: qualitySummary(datasets, DATASET_QUALITY_FIELDS),
    },
    series: {
      count: series.length,
      quality: qualitySummary(series, SERIES_QUALITY_FIELDS),
    },
  };
}

export function emptyDownloadBucket() {
  return {
    total: 0,
    byType: zeroByType(),
    datasets: {},
    byCatalogInstance: Object.create(null),
  };
}

const sourceIdOf = (value, fallback = "legacy") =>
  String(value || fallback).trim() || fallback;

const canonicalEventId = (value) => String(value || "").trim().toLowerCase();

const normalizeLocation = (value, fallbackSourceId = "legacy") => {
  if (!value || typeof value !== "object") return null;
  const url = String(value.url || "").trim();
  if (!url) return null;
  return {
    sourceId: sourceIdOf(value.sourceId, fallbackSourceId),
    url,
  };
};

const uniqueLocations = (locations = []) => {
  const seen = new Set();
  return locations.filter((location) => {
    if (!location) return false;
    const key = `${location.sourceId}\u0000${location.url}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

const datasetBuckets = (value) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};

const normalizeByType = (value = {}) =>
  Object.fromEntries(
    EVENT_TYPES.map((type) => [type, Math.max(0, Number(value?.[type]) || 0)])
  );

const normalizeDatasets = (value) =>
  Object.fromEntries(
    Object.entries(datasetBuckets(value))
      .map(([key, entry]) => {
        if (!entry || typeof entry !== "object") return null;
        const datasetUrl = String(entry.datasetUrl || key || "").trim();
        if (!datasetUrl) return null;
        const byType = normalizeByType(entry.byType);
        const total = totalByType(byType);
        if (!total) return null;
        return [
          datasetUrl,
          {
            ...entry,
            datasetUrl,
            title: String(entry.title || "").trim(),
            total,
            byType,
          },
        ];
      })
      .filter(Boolean)
  );

const normalizeDownloadCounters = (value = {}) => {
  const byType = normalizeByType(value.byType);
  return {
    total: totalByType(byType),
    byType,
    datasets: normalizeDatasets(value.datasets),
  };
};

const normalizeSourceBucket = (value, fallbackId, fallbackLabel = fallbackId) => {
  const counters = normalizeDownloadCounters(value);
  return {
    id: sourceIdOf(value?.id, fallbackId),
    label: String(value?.label || fallbackLabel || fallbackId).trim() || fallbackId,
    ...counters,
  };
};

const normalizeDownloadBucket = (
  value,
  { legacySourceId = "legacy", legacySourceLabel = "Legacy" } = {}
) => {
  const counters = normalizeDownloadCounters(value);
  const normalized = {
    ...counters,
    byCatalogInstance: Object.create(null),
  };
  const rawSources = value?.byCatalogInstance;
  const entries = Array.isArray(rawSources)
    ? rawSources.map((entry) => [entry?.id, entry])
    : Object.entries(
        rawSources && typeof rawSources === "object" ? rawSources : {}
      );
  entries.forEach(([key, entry]) => {
    if (!entry || typeof entry !== "object") return;
    const id = sourceIdOf(entry.id, key);
    normalized.byCatalogInstance[id] = normalizeSourceBucket(entry, id, id);
  });
  // Schema-v1 state had only global buckets. Attribute retained history to the
  // legacy source so upgrading does not make historic per-instance totals vanish.
  if (!entries.length && counters.total > 0) {
    normalized.byCatalogInstance[legacySourceId] = normalizeSourceBucket(
      counters,
      legacySourceId,
      legacySourceLabel
    );
  }
  return normalized;
};

const syncLegacyLocationFields = (record) => {
  const urls = Array.from(new Set((record.locations || []).map(({ url }) => url)));
  record.url = urls[0] || "";
  record.urls = urls;
  return record;
};

export function normalizeDownloadState(
  value,
  { legacySourceId = "legacy", legacySourceLabel = "Legacy" } = {}
) {
  const state = value && typeof value === "object" ? value : {};
  const rawMonths =
    state.months && typeof state.months === "object" ? state.months : {};
  const months = Object.fromEntries(
    Object.entries(rawMonths).map(([month, bucket]) => [
      month,
      normalizeDownloadBucket(bucket, { legacySourceId, legacySourceLabel }),
    ])
  );
  const rawProcessed =
    state.processed && typeof state.processed === "object" ? state.processed : {};
  const processed = Object.create(null);
  Object.entries(rawProcessed).forEach(([eventId, record]) => {
    if (!record || typeof record !== "object") return;
    const normalizedEventId = canonicalEventId(eventId);
    if (!normalizedEventId) return;
    const fallbackSourceId = sourceIdOf(record.sourceId, legacySourceId);
    const locations = uniqueLocations(
      [
        ...(Array.isArray(record.locations) ? record.locations : []),
        ...[record.url, ...(Array.isArray(record.urls) ? record.urls : [])].map(
          (url) => ({ sourceId: fallbackSourceId, url })
        ),
      ].map((location) => normalizeLocation(location, fallbackSourceId))
    );
    const normalizedRecord = syncLegacyLocationFields({
      ...record,
      sourceId: fallbackSourceId,
      fingerprint: String(record.fingerprint || "").trim(),
      locations,
      conflictFingerprints: Array.from(
        new Set(
          (Array.isArray(record.conflictFingerprints)
            ? record.conflictFingerprints
            : []
          )
            .map((value) => String(value || "").trim())
            .filter(Boolean)
        )
      ),
    });
    const existing = processed[normalizedEventId];
    if (!existing) {
      processed[normalizedEventId] = normalizedRecord;
      return;
    }
    existing.locations = uniqueLocations([
      ...(existing.locations || []),
      ...(normalizedRecord.locations || []),
    ]);
    if (
      existing.fingerprint &&
      normalizedRecord.fingerprint &&
      existing.fingerprint !== normalizedRecord.fingerprint
    ) {
      existing.conflictFingerprints = Array.from(
        new Set([
          ...(existing.conflictFingerprints || []),
          ...(normalizedRecord.conflictFingerprints || []),
          normalizedRecord.fingerprint,
        ])
      );
    } else if (!existing.fingerprint) {
      existing.fingerprint = normalizedRecord.fingerprint;
    }
    syncLegacyLocationFields(existing);
  });
  return {
    months,
    processed,
  };
}

export function normalizeMalformedEventState(value, now = new Date()) {
  const state = value && typeof value === "object" ? value : {};
  const fallback = now instanceof Date ? now : new Date(now);
  const fallbackIso = Number.isNaN(fallback.getTime())
    ? new Date().toISOString()
    : fallback.toISOString();
  const normalized = {};
  Object.entries(state).forEach(([resourceUrl, record]) => {
    if (!resourceUrl || !record || typeof record !== "object") return;
    const firstSeen = new Date(record.firstSeenAt || "");
    normalized[resourceUrl] = {
      firstSeenAt: Number.isNaN(firstSeen.getTime())
        ? fallbackIso
        : firstSeen.toISOString(),
      sourceId: sourceIdOf(record.sourceId, "legacy"),
    };
  });
  return normalized;
}

export function eventRetentionTime(firstSeenAt, lastModified) {
  const modified = new Date(lastModified || "");
  if (!Number.isNaN(modified.getTime())) return modified.getTime();
  const firstSeen = new Date(firstSeenAt || "");
  return Number.isNaN(firstSeen.getTime()) ? Number.NaN : firstSeen.getTime();
}

export function catalogEventFingerprint(event = {}) {
  const occurredAt = new Date(event.occurredAt || "");
  const payload = {
    eventType: String(event.eventType || "").trim(),
    datasetUrl: String(event.datasetUrl || "").trim(),
    datasetTitle: String(event.datasetTitle || "").trim(),
    registryContext: String(event.registryContext || "").trim(),
    occurredAt: Number.isNaN(occurredAt.getTime())
      ? String(event.occurredAt || "").trim()
      : occurredAt.toISOString(),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

const addLocation = (record, event) => {
  const location = normalizeLocation({
    sourceId: sourceIdOf(event.sourceId),
    url: event.resourceDocumentUrl,
  });
  if (location) {
    record.locations = uniqueLocations([...(record.locations || []), location]);
  }
  return syncLegacyLocationFields(record);
};

const incrementDataset = (bucket, event) => {
  const datasetUrl = String(event.datasetUrl || "").trim();
  if (!datasetUrl) return;
  const dataset = bucket.datasets[datasetUrl] || {
    datasetUrl,
    title: "",
    total: 0,
    byType: zeroByType(),
  };
  dataset.byType = normalizeByType(dataset.byType);
  dataset.title = String(event.datasetTitle || dataset.title || "").trim();
  dataset.total += 1;
  dataset.byType[event.eventType] += 1;
  bucket.datasets[datasetUrl] = dataset;
};

const incrementBucket = (bucket, event) => {
  bucket.byType = normalizeByType(bucket.byType);
  bucket.datasets = datasetBuckets(bucket.datasets);
  bucket.total = Math.max(0, Number(bucket.total) || 0) + 1;
  bucket.byType[event.eventType] += 1;
  incrementDataset(bucket, event);
};

export function recordDownloadEvent(downloadState, event, timezone) {
  if (!isIngestibleCatalogEventType(event?.eventType)) {
    return { added: false, duplicate: false, conflict: false, fingerprint: "" };
  }
  const retired = RETIRED_EVENT_TYPES.includes(event.eventType);
  const eventId = canonicalEventId(event?.eventId);
  if (!eventId) {
    return { added: false, duplicate: false, conflict: false, fingerprint: "" };
  }
  const fingerprint = catalogEventFingerprint(event);
  const sourceId = sourceIdOf(event.sourceId);
  const sourceLabel = String(event.sourceLabel || sourceId).trim() || sourceId;
  const existing = downloadState.processed[eventId];
  if (existing) {
    addLocation(existing, event);
    if (!existing.sourceId) existing.sourceId = sourceId;
    if (!existing.fingerprint) existing.fingerprint = fingerprint;
    const conflict = existing.fingerprint !== fingerprint;
    if (conflict) {
      existing.conflictFingerprints = Array.from(
        new Set([...(existing.conflictFingerprints || []), fingerprint])
      );
    }
    return { added: false, duplicate: true, conflict, fingerprint };
  }
  const month = monthInTimezone(event.occurredAt, timezone);
  if (!month) {
    return { added: false, duplicate: false, conflict: false, fingerprint };
  }
  const resourceDocumentUrl = String(event.resourceDocumentUrl || "").trim();
  const processedRecord = syncLegacyLocationFields({
    sourceId,
    fingerprint,
    conflictFingerprints: [],
    locations: resourceDocumentUrl
      ? [{ sourceId, url: resourceDocumentUrl }]
      : [],
    occurredAt: new Date(event.occurredAt).toISOString(),
  });
  if (retired) {
    downloadState.processed[eventId] = processedRecord;
    return {
      added: false,
      duplicate: false,
      conflict: false,
      fingerprint,
      ignored: true,
    };
  }
  const bucket = downloadState.months[month] || emptyDownloadBucket();
  bucket.byCatalogInstance =
    bucket.byCatalogInstance || Object.create(null);
  incrementBucket(bucket, event);
  const sourceBucket =
    bucket.byCatalogInstance[sourceId] ||
    normalizeSourceBucket({}, sourceId, sourceLabel);
  sourceBucket.label = sourceLabel;
  incrementBucket(sourceBucket, event);
  bucket.byCatalogInstance[sourceId] = sourceBucket;
  downloadState.months[month] = bucket;
  downloadState.processed[eventId] = processedRecord;
  return { added: true, duplicate: false, conflict: false, fingerprint };
}

export function addDownloadEvent(downloadState, event, timezone) {
  return recordDownloadEvent(downloadState, event, timezone).added;
}

export function pruneDownloadState(downloadState, monthsToKeep, timezone = "UTC") {
  const keep = new Set(monthsToKeep);
  Object.keys(downloadState.months).forEach((month) => {
    if (!keep.has(month)) delete downloadState.months[month];
  });
  Object.entries(downloadState.processed).forEach(([eventId, record]) => {
    const hasRawResources = (record?.locations || []).some(({ url }) => url);
    const month = monthInTimezone(record?.occurredAt, timezone);
    // Keep an URL-free tombstone for as long as its aggregate month remains.
    // This prevents a replayed UUID from incrementing a retained aggregate.
    if (!hasRawResources && month && !keep.has(month)) {
      delete downloadState.processed[eventId];
    }
  });
}

const emptySurveyRatings = () =>
  Object.fromEntries(SURVEY_RATINGS.map((rating) => [String(rating), 0]));

const normalizeSurveyQuestionCounters = (value = {}) => {
  const ratings = Object.fromEntries(
    SURVEY_RATINGS.map((rating) => [
      String(rating),
      Math.max(0, Number(value?.ratings?.[rating]) || 0),
    ])
  );
  const responseCount = Object.values(ratings).reduce(
    (total, count) => total + count,
    0
  );
  const positiveCount = ratings["4"] + ratings["5"];
  return { responseCount, positiveCount, ratings };
};

const emptySurveyQuestions = () =>
  Object.fromEntries(
    SURVEY_QUESTIONS.map((question) => [
      question,
      { responseCount: 0, positiveCount: 0, ratings: emptySurveyRatings() },
    ])
  );

export function emptySurveyBucket() {
  return {
    questions: emptySurveyQuestions(),
    byCatalogInstance: Object.create(null),
  };
}

const normalizeSurveyQuestions = (value = {}) =>
  Object.fromEntries(
    SURVEY_QUESTIONS.map((question) => [
      question,
      normalizeSurveyQuestionCounters(value?.[question]),
    ])
  );

const normalizeSurveySourceBucket = (
  value,
  fallbackId,
  fallbackLabel = fallbackId
) => ({
  id: sourceIdOf(value?.id, fallbackId),
  label: String(value?.label || fallbackLabel || fallbackId).trim() || fallbackId,
  questions: normalizeSurveyQuestions(value?.questions),
});

const normalizeSurveyBucket = (value = {}) => {
  const normalized = {
    questions: normalizeSurveyQuestions(value?.questions),
    byCatalogInstance: Object.create(null),
  };
  const rawSources = value?.byCatalogInstance;
  const entries = Array.isArray(rawSources)
    ? rawSources.map((entry) => [entry?.id, entry])
    : Object.entries(
        rawSources && typeof rawSources === "object" ? rawSources : {}
      );
  entries.forEach(([key, entry]) => {
    if (!entry || typeof entry !== "object") return;
    const id = sourceIdOf(entry.id, key);
    normalized.byCatalogInstance[id] = normalizeSurveySourceBucket(
      entry,
      id,
      id
    );
  });
  return normalized;
};

export function normalizeSurveyState(value) {
  const state = value && typeof value === "object" ? value : {};
  const rawMonths =
    state.months && typeof state.months === "object" ? state.months : {};
  return {
    months: Object.fromEntries(
      Object.entries(rawMonths).map(([month, bucket]) => [
        month,
        normalizeSurveyBucket(bucket),
      ])
    ),
    processed: normalizeDownloadState(
      { processed: state.processed },
      { legacySourceId: "survey", legacySourceLabel: "Survey" }
    ).processed,
  };
}

export function surveyEventFingerprint(event = {}) {
  const occurredAt = new Date(event.occurredAt || "");
  const payload = {
    surveyVersion: String(event.surveyVersion || "").trim(),
    question: String(event.question || event.questionId || "").trim(),
    rating: Number(event.rating),
    catalogSurface: String(event.catalogSurface || "").trim(),
    occurredAt: Number.isNaN(occurredAt.getTime())
      ? String(event.occurredAt || "").trim()
      : occurredAt.toISOString(),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

const incrementSurveyQuestion = (questions, event) => {
  const question = String(event.question || event.questionId || "").trim();
  const counters = normalizeSurveyQuestionCounters(questions?.[question]);
  const rating = String(Number(event.rating));
  counters.ratings[rating] += 1;
  counters.responseCount += 1;
  if (rating === "4" || rating === "5") counters.positiveCount += 1;
  questions[question] = counters;
};

export function recordSurveyEvent(surveyState, event, timezone) {
  const surveyVersion = String(event?.surveyVersion || "").trim();
  const question = String(event?.question || event?.questionId || "").trim();
  const rating = Number(event?.rating);
  const catalogSurface = String(event?.catalogSurface || "").trim();
  const eventId = canonicalEventId(event?.eventId);
  if (
    surveyVersion !== SURVEY_VERSION ||
    !SURVEY_QUESTIONS.includes(question) ||
    !Number.isInteger(rating) ||
    !SURVEY_RATINGS.includes(rating) ||
    !SURVEY_SURFACES.includes(catalogSurface) ||
    !eventId
  ) {
    return { added: false, duplicate: false, conflict: false, fingerprint: "" };
  }

  const fingerprint = surveyEventFingerprint(event);
  const sourceId = sourceIdOf(event.sourceId, "survey");
  const sourceLabel = String(event.sourceLabel || sourceId).trim() || sourceId;
  const existing = surveyState.processed[eventId];
  if (existing) {
    addLocation(existing, event);
    if (!existing.sourceId) existing.sourceId = sourceId;
    if (!existing.fingerprint) existing.fingerprint = fingerprint;
    const conflict = existing.fingerprint !== fingerprint;
    if (conflict) {
      existing.conflictFingerprints = Array.from(
        new Set([...(existing.conflictFingerprints || []), fingerprint])
      );
    }
    return { added: false, duplicate: true, conflict, fingerprint };
  }

  const month = monthInTimezone(event.occurredAt, timezone);
  if (!month) {
    return { added: false, duplicate: false, conflict: false, fingerprint };
  }
  const occurredAt = new Date(event.occurredAt);
  if (Number.isNaN(occurredAt.getTime())) {
    return { added: false, duplicate: false, conflict: false, fingerprint };
  }

  const resourceDocumentUrl = String(event.resourceDocumentUrl || "").trim();
  surveyState.processed[eventId] = syncLegacyLocationFields({
    sourceId,
    fingerprint,
    conflictFingerprints: [],
    locations: resourceDocumentUrl
      ? [{ sourceId, url: resourceDocumentUrl }]
      : [],
    occurredAt: occurredAt.toISOString(),
  });
  const bucket = surveyState.months[month] || emptySurveyBucket();
  bucket.questions = normalizeSurveyQuestions(bucket.questions);
  bucket.byCatalogInstance =
    bucket.byCatalogInstance || Object.create(null);
  incrementSurveyQuestion(bucket.questions, event);
  const sourceBucket =
    bucket.byCatalogInstance[sourceId] ||
    normalizeSurveySourceBucket({}, sourceId, sourceLabel);
  sourceBucket.label = sourceLabel;
  incrementSurveyQuestion(sourceBucket.questions, event);
  bucket.byCatalogInstance[sourceId] = sourceBucket;
  surveyState.months[month] = bucket;
  return { added: true, duplicate: false, conflict: false, fingerprint };
}

export function pruneSurveyState(surveyState, monthsToKeep, timezone = "UTC") {
  const keep = new Set(monthsToKeep);
  Object.keys(surveyState.months).forEach((month) => {
    if (!keep.has(month)) delete surveyState.months[month];
  });
  Object.entries(surveyState.processed).forEach(([eventId, record]) => {
    const hasRawResources = (record?.locations || []).some(({ url }) => url);
    const month = monthInTimezone(record?.occurredAt, timezone);
    if (!hasRawResources && month && !keep.has(month)) {
      delete surveyState.processed[eventId];
    }
  });
}

const mergeSurveyQuestionCounters = (target, value = {}) => {
  const counters = normalizeSurveyQuestionCounters(value);
  SURVEY_RATINGS.forEach((rating) => {
    target.ratings[String(rating)] += counters.ratings[String(rating)];
  });
  target.responseCount += counters.responseCount;
  target.positiveCount += counters.positiveCount;
};

const snapshotSurveyQuestionCounters = (value = {}) => {
  const counters = normalizeSurveyQuestionCounters(value);
  return {
    ...counters,
    positiveRate: rate(counters.positiveCount, counters.responseCount),
  };
};

export function surveySnapshot(surveyState, monthsToKeep, sources = []) {
  const sourceMetadata = new Map();
  sources.forEach((source) => {
    const id = sourceIdOf(source?.id, "");
    if (!id || sourceMetadata.has(id)) return;
    sourceMetadata.set(id, {
      id,
      label: String(source?.label || id).trim() || id,
    });
  });
  monthsToKeep.forEach((month) => {
    const bucket = surveyState.months[month] || emptySurveyBucket();
    Object.entries(bucket.byCatalogInstance || {}).forEach(([key, entry]) => {
      const id = sourceIdOf(entry?.id, key);
      if (!sourceMetadata.has(id)) {
        sourceMetadata.set(id, {
          id,
          label: String(entry?.label || id).trim() || id,
        });
      }
    });
  });

  const questions = Object.fromEntries(
    SURVEY_QUESTIONS.map((question) => {
      const total = normalizeSurveyQuestionCounters();
      const monthly = [];
      const sourceResults = new Map(
        Array.from(sourceMetadata.values()).map(({ id, label }) => [
          id,
          {
            id,
            label,
            counters: normalizeSurveyQuestionCounters(),
            monthly: [],
          },
        ])
      );
      monthsToKeep.forEach((month) => {
        const bucket = surveyState.months[month] || emptySurveyBucket();
        const monthCounters = normalizeSurveyQuestionCounters(
          bucket.questions?.[question]
        );
        monthly.push({
          month,
          ...snapshotSurveyQuestionCounters(monthCounters),
        });
        mergeSurveyQuestionCounters(total, monthCounters);
        sourceResults.forEach((sourceResult, sourceId) => {
          const sourceCounters = normalizeSurveyQuestionCounters(
            bucket.byCatalogInstance?.[sourceId]?.questions?.[question]
          );
          sourceResult.monthly.push({
            month,
            ...snapshotSurveyQuestionCounters(sourceCounters),
          });
          mergeSurveyQuestionCounters(sourceResult.counters, sourceCounters);
        });
      });
      return [
        question,
        {
          ...snapshotSurveyQuestionCounters(total),
          monthly,
          byCatalogInstance: Array.from(sourceResults.values()).map(
            ({ id, label, counters, monthly: sourceMonthly }) => ({
              id,
              label,
              ...snapshotSurveyQuestionCounters(counters),
              monthly: sourceMonthly,
            })
          ),
        },
      ];
    })
  );
  return { version: SURVEY_VERSION, questions };
}

export function sanitizeSurveySnapshot(value = {}) {
  const snapshot = value && typeof value === "object" ? value : {};
  return {
    version: SURVEY_VERSION,
    questions: Object.fromEntries(
      SURVEY_QUESTIONS.map((question) => {
        const current = snapshot.questions?.[question] || {};
        const sanitized = snapshotSurveyQuestionCounters(current);
        const monthly = (Array.isArray(current.monthly) ? current.monthly : []).map(
          (entry) => ({
            month: String(entry?.month || ""),
            ...snapshotSurveyQuestionCounters(entry),
          })
        );
        const byCatalogInstance = (
          Array.isArray(current.byCatalogInstance)
            ? current.byCatalogInstance
            : Object.values(
                current.byCatalogInstance &&
                  typeof current.byCatalogInstance === "object"
                  ? current.byCatalogInstance
                  : {}
              )
        ).flatMap((entry) => {
          if (!entry || typeof entry !== "object") return [];
          const id = String(entry.id || "").trim();
          if (!id) return [];
          return [{
            id,
            label: String(entry.label || id).trim() || id,
            ...snapshotSurveyQuestionCounters(entry),
            monthly: (Array.isArray(entry.monthly) ? entry.monthly : []).map(
              (month) => ({
                month: String(month?.month || ""),
                ...snapshotSurveyQuestionCounters(month),
              })
            ),
          }];
        });
        return [question, { ...sanitized, monthly, byCatalogInstance }];
      })
    ),
  };
}

const mergeDownloadCounters = (target, value = {}) => {
  const byType = normalizeByType(value.byType);
  target.total += totalByType(byType);
  EVENT_TYPES.forEach((type) => {
    target.byType[type] += byType[type];
  });
  Object.entries(value.datasets || {}).forEach(([key, entry]) => {
    if (!entry || typeof entry !== "object") return;
    const datasetUrl = String(entry.datasetUrl || key || "").trim();
    if (!datasetUrl) return;
    const entryByType = normalizeByType(entry.byType);
    const entryTotal = totalByType(entryByType);
    if (!entryTotal) return;
    const existing = target.datasets[datasetUrl] || {
      datasetUrl,
      title: "",
      total: 0,
      byType: zeroByType(),
    };
    existing.title = String(entry.title || existing.title || "").trim();
    existing.total += entryTotal;
    EVENT_TYPES.forEach((type) => {
      existing.byType[type] += entryByType[type];
    });
    target.datasets[datasetUrl] = existing;
  });
};

const snapshotDatasets = (datasets) =>
  Object.values(datasets).sort(
    (left, right) =>
      right.total - left.total || left.datasetUrl.localeCompare(right.datasetUrl)
  );

const sanitizeSnapshotDatasets = (value) => {
  const entries = Array.isArray(value)
    ? value
    : Object.values(datasetBuckets(value));
  return entries
    .flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const datasetUrl = String(entry.datasetUrl || "").trim();
      if (!datasetUrl) return [];
      const byType = normalizeByType(entry.byType);
      const total = totalByType(byType);
      if (!total) return [];
      return [{
        ...entry,
        datasetUrl,
        title: String(entry.title || "").trim(),
        total,
        byType,
      }];
    })
    .sort(
      (left, right) =>
        right.total - left.total || left.datasetUrl.localeCompare(right.datasetUrl)
    );
};

const sanitizeMonthlyCounters = (value = {}) => {
  const byType = normalizeByType(value.byType);
  return {
    ...value,
    total: totalByType(byType),
    byType,
  };
};

export function sanitizeDownloadsSnapshot(value = {}) {
  const byType = normalizeByType(value.byType);
  const rawSources = Array.isArray(value.byCatalogInstance)
    ? value.byCatalogInstance
    : Object.values(
        value.byCatalogInstance && typeof value.byCatalogInstance === "object"
          ? value.byCatalogInstance
          : {}
      );
  return {
    ...value,
    total: totalByType(byType),
    byType,
    datasets: sanitizeSnapshotDatasets(value.datasets),
    monthly: (Array.isArray(value.monthly) ? value.monthly : []).map(
      sanitizeMonthlyCounters
    ),
    byCatalogInstance: rawSources.flatMap((source) => {
      if (!source || typeof source !== "object") return [];
      const sourceByType = normalizeByType(source.byType);
      return [{
        ...source,
        total: totalByType(sourceByType),
        byType: sourceByType,
        datasets: sanitizeSnapshotDatasets(source.datasets),
        monthly: (Array.isArray(source.monthly) ? source.monthly : []).map(
          sanitizeMonthlyCounters
        ),
      }];
    }),
  };
}

export function sanitizeStatisticsSnapshotDownloads(value = {}) {
  const snapshot = value && typeof value === "object" ? value : {};
  const sanitized = {
    ...snapshot,
    schemaVersion: STATISTICS_SCHEMA_VERSION,
    downloads: sanitizeDownloadsSnapshot(snapshot.downloads),
    survey: sanitizeSurveySnapshot(snapshot.survey),
  };
  return {
    snapshot: sanitized,
    changed: JSON.stringify(sanitized) !== JSON.stringify(snapshot),
  };
}

export function downloadsSnapshot(downloadState, monthsToKeep, sources = []) {
  const result = emptyDownloadBucket();
  const monthly = [];
  const sourceMetadata = new Map();
  sources.forEach((source) => {
    const id = sourceIdOf(source?.id, "");
    if (!id || sourceMetadata.has(id)) return;
    sourceMetadata.set(id, {
      id,
      label: String(source?.label || id).trim() || id,
      legacy: Boolean(source?.legacy),
    });
  });
  monthsToKeep.forEach((month) => {
    const bucket = downloadState.months[month] || emptyDownloadBucket();
    Object.entries(bucket.byCatalogInstance || {}).forEach(([key, entry]) => {
      const id = sourceIdOf(entry?.id, key);
      if (!sourceMetadata.has(id)) {
        sourceMetadata.set(id, {
          id,
          label: String(entry?.label || id).trim() || id,
          legacy: id === "legacy",
        });
      }
    });
  });
  const sourceResults = new Map(
    Array.from(sourceMetadata.values()).map(({ id, label, legacy }) => [
      id,
      { id, label, legacy, ...emptyDownloadBucket(), monthly: [] },
    ])
  );
  for (const month of monthsToKeep) {
    const bucket = downloadState.months[month] || emptyDownloadBucket();
    const byType = normalizeByType(bucket.byType);
    monthly.push({ month, total: totalByType(byType), byType });
    mergeDownloadCounters(result, bucket);
    sourceResults.forEach((sourceResult, sourceId) => {
      const sourceBucket = bucket.byCatalogInstance?.[sourceId];
      const sourceByType = normalizeByType(sourceBucket?.byType);
      sourceResult.monthly.push({
        month,
        total: totalByType(sourceByType),
        byType: sourceByType,
      });
      if (sourceBucket) mergeDownloadCounters(sourceResult, sourceBucket);
    });
  }
  return {
    total: result.total,
    byType: result.byType,
    datasets: snapshotDatasets(result.datasets),
    monthly,
    byCatalogInstance: Array.from(sourceResults.values())
      .filter((source) => !source.legacy || source.total > 0)
      .map(
        ({ byCatalogInstance: _nested, datasets, legacy: _legacy, ...source }) => ({
          ...source,
          datasets: snapshotDatasets(datasets),
        })
      ),
  };
}

export function safeErrorMessage(error, sensitiveValues = []) {
  let message = String(error?.message || error || "Unknown error");
  for (const value of sensitiveValues) {
    if (!value) continue;
    for (const candidate of [
      String(value),
      encodeURI(String(value)),
      encodeURIComponent(String(value)),
    ]) {
      message = message.split(candidate).join("[redacted]");
    }
  }
  if (sensitiveValues.some(Boolean)) {
    message = message.replace(/https?:\/\/[^\s\])}'"]+/gi, "[redacted]");
  }
  return message.slice(0, 500);
}
