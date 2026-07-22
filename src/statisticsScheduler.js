import {
  config,
  isValidStatisticsEventSourceId,
  normalizeRelativeResourcePath,
} from "./config.js";
import { listRegistryMembers } from "./solidConnections.js";
import {
  STATISTICS_SCHEMA_VERSION,
  catalogSummary,
  downloadsSnapshot,
  eventRetentionTime,
  isIngestibleCatalogEventType,
  monthInTimezone,
  normalizeDownloadState,
  normalizeMalformedEventState,
  normalizeSurveyState,
  pruneDownloadState,
  pruneSurveyState,
  pseudonymizeWebId,
  rate,
  recordDownloadEvent,
  recordSurveyEvent,
  retainedMonths,
  safeErrorMessage,
  sanitizeStatisticsSnapshotDownloads,
  surveySnapshot,
} from "./statisticsModel.js";
import {
  deleteResource,
  deriveSurveyEventSources,
  ensureEventSourceContainers,
  ensureStatisticsContainers,
  listContainerResources,
  putJsonAtomic,
  readJson,
  reconcileEventSourceAcl,
  reconcileStatisticsAcl,
  statisticsUrls,
} from "./statisticsPod.js";
import {
  discoverMemberResources,
  loadActivity,
  loadCatalogEvent,
  loadCatalogSurveyEvent,
  loadCatalogItems,
} from "./statisticsSources.js";
import {
  isStatisticsUrlWithinBase,
  isSafeStatisticsHttpUrl,
  requireSafeStatisticsHttpUrl,
  UnsafeStatisticsUrlError,
} from "./statisticsUrlSafety.js";

const defaultHealth = (enabled) => ({
  ok: !enabled,
  enabled,
  running: false,
  status: enabled ? "waiting" : "disabled",
  lastStartedAt: null,
  lastCompletedAt: null,
  lastSuccessAt: null,
  durationMs: null,
  registryCount: 0,
  accountCount: 0,
  partialErrorCount: 0,
  lastError: null,
});

class StatisticsConfigurationError extends Error {}

const withTimeout = (fetch, timeoutMs) => async (url, options = {}) => {
  requireSafeStatisticsHttpUrl(url);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...options,
      redirect: "manual",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
};

const sourceIdFromRecord = (record) =>
  String(record?.sourceId || "legacy").trim() || "legacy";

const makePartialError = (scope, source, error, sensitive = []) => ({
  scope,
  source,
  message: safeErrorMessage(error, sensitive),
});

export function resolveStatisticsEventSources(statisticsConfig, urls) {
  const explicit = Array.isArray(statisticsConfig?.eventSources)
    ? statisticsConfig.eventSources
    : [];
  const configured =
    Boolean(statisticsConfig?.eventSourcesConfigured) || explicit.length > 0;
  const legacyAppendEnabled =
    !configured || statisticsConfig?.includeLegacyEventSource !== false;
  const sources = explicit
    .filter(
      (source) =>
        String(source?.url || "").replace(/\/+$/, "") + "/" !== urls.downloads
    )
    .map((source) => ({
      ...source,
      legacy: false,
      appendEnabled: true,
      optionalMissing: false,
    }));
  // Even after append has been disabled, retain a read-only Legacy source so
  // previously written events are drained and eventually retention-cleaned.
  sources.push({
    id: "legacy",
    label: "Legacy",
    url: urls.downloads,
    legacy: true,
    appendEnabled: legacyAppendEnabled,
    optionalMissing: !legacyAppendEnabled,
  });
  const seenUrls = new Set();
  return sources.filter((source) => {
    const url = String(source?.url || "").replace(/\/+$/, "") + "/";
    if (seenUrls.has(url)) return false;
    seenUrls.add(url);
    source.url = url;
    return true;
  });
}

export async function collectEventSourceListings(
  sources,
  fetch,
  listResources = listContainerResources
) {
  const listings = [];
  for (const source of sources || []) {
    let unsafeReferenceCount = 0;
    try {
      const resources = await listResources(source.url, fetch, {
        missingAsEmpty: Boolean(source.optionalMissing),
        onUnsafeResource: () => {
          unsafeReferenceCount += 1;
        },
      });
      listings.push({
        source,
        available: true,
        resources: new Set(resources),
        unsafeReferenceCount,
        error: null,
      });
    } catch (error) {
      listings.push({
        source,
        available: false,
        resources: new Set(),
        unsafeReferenceCount: 0,
        error,
      });
    }
  }
  return listings;
}

export async function cleanupProcessedEventLocations({
  downloadState,
  listingsBySource,
  fetch,
  cutoff,
  monthsToKeep,
  timezone,
  removeResource = deleteResource,
}) {
  let changed = false;
  let failures = 0;
  for (const [eventId, processed] of Object.entries(downloadState.processed || {})) {
    const occurredAt = new Date(processed?.occurredAt || "");
    if (Number.isNaN(occurredAt.getTime()) || occurredAt.getTime() >= cutoff) continue;
    const originalLocations = Array.isArray(processed.locations)
      ? processed.locations
      : [];
    const remainingLocations = [];
    for (const location of originalLocations) {
      const listing = listingsBySource.get(sourceIdFromRecord(location));
      if (!listing?.available) {
        remainingLocations.push(location);
        continue;
      }
      if (!listing.resources.has(location.url)) {
        changed = true;
        continue;
      }
      try {
        await removeResource(location.url, fetch);
        listing.resources.delete(location.url);
        changed = true;
      } catch {
        remainingLocations.push(location);
        failures += 1;
      }
    }
    processed.locations = remainingLocations;
    processed.urls = Array.from(
      new Set(remainingLocations.map(({ url }) => url).filter(Boolean))
    );
    processed.url = processed.urls[0] || "";
    const processedMonth = monthInTimezone(processed?.occurredAt, timezone);
    if (
      !remainingLocations.length &&
      processedMonth &&
      !monthsToKeep.includes(processedMonth)
    ) {
      delete downloadState.processed[eventId];
      changed = true;
    }
  }
  return { changed, failures };
}

export async function cleanupMalformedEventResources({
  malformedEvents,
  listingsBySource,
  fetch,
  cutoff,
  removeResource = deleteResource,
}) {
  let changed = false;
  let failures = 0;
  for (const [resourceUrl, malformed] of Object.entries(malformedEvents || {})) {
    const listing = listingsBySource.get(sourceIdFromRecord(malformed));
    if (!listing?.available || !listing.resources.has(resourceUrl)) continue;
    let lastModified = "";
    try {
      const response = await fetch(resourceUrl, { method: "HEAD" });
      if (response.status === 404) {
        delete malformedEvents[resourceUrl];
        changed = true;
        continue;
      }
      if (response.ok) {
        lastModified = response.headers.get("last-modified") || "";
      }
    } catch {
      // Persisted firstSeenAt remains the fallback retention timestamp.
    }
    const retentionTime = eventRetentionTime(
      malformed.firstSeenAt,
      lastModified
    );
    if (Number.isNaN(retentionTime) || retentionTime >= cutoff) continue;
    try {
      await removeResource(resourceUrl, fetch);
      delete malformedEvents[resourceUrl];
      listing.resources.delete(resourceUrl);
      changed = true;
    } catch {
      failures += 1;
    }
  }
  return { changed, failures };
}

export function buildRegistryEntryDiagnostic(registryId, invalidEntryCount) {
  const count = Math.max(0, Number(invalidEntryCount) || 0);
  if (!count) return null;
  const message = `${count} registry ${count === 1 ? "entry" : "entries"}`;
  return {
    message,
    partialError: {
      scope: "registry-entries",
      source: String(registryId || "registry"),
      message,
    },
  };
}

export function publicStatisticsHealth(health = {}) {
  return {
    enabled: Boolean(health.enabled),
    ok: Boolean(health.ok),
    running: Boolean(health.running),
    status: String(health.status || "unknown"),
    lastStartedAt: health.lastStartedAt || null,
    lastCompletedAt: health.lastCompletedAt || null,
    lastSuccessAt: health.lastSuccessAt || null,
    durationMs: Number.isFinite(health.durationMs) ? health.durationMs : null,
    partialErrorCount: Number.isFinite(health.partialErrorCount)
      ? health.partialErrorCount
      : 0,
    lastError: health.lastError || null,
  };
}

export function buildCleanupPartialErrors(failures = {}) {
  const definitions = [
    ["rawEvents", "raw-events", "Raw event retention cleanup was incomplete."],
    [
      "malformedEvents",
      "malformed-events",
      "Malformed event retention cleanup was incomplete.",
    ],
    [
      "monthlySnapshots",
      "monthly-snapshots",
      "Monthly snapshot retention cleanup was incomplete.",
    ],
    ["stateWrites", "aggregation-state", "Retention state cleanup was not persisted."],
  ];
  return definitions
    .filter(([key]) => Number(failures[key]) > 0)
    .map(([, source, message]) => ({ scope: "retention", source, message }));
}

export async function reconcileMonthlySnapshots({
  resourceUrls = [],
  monthsToKeep = [],
  currentMonth = "",
  fetch,
  readSnapshot = readJson,
  writeSnapshot = putJsonAtomic,
  removeResource = deleteResource,
} = {}) {
  let failures = 0;
  for (const resourceUrl of resourceUrls) {
    const match = /\/(\d{4}-\d{2})\.json$/.exec(new URL(resourceUrl).pathname);
    if (!match) continue;
    const month = match[1];
    if (!monthsToKeep.includes(month)) {
      try {
        await removeResource(resourceUrl, fetch);
      } catch {
        failures += 1;
      }
      continue;
    }
    if (month === currentMonth) continue;
    try {
      const existing = await readSnapshot(resourceUrl, fetch, null);
      if (!existing) continue;
      const sanitized = sanitizeStatisticsSnapshotDownloads(existing);
      if (sanitized.changed) {
        await writeSnapshot(resourceUrl, fetch, sanitized.snapshot);
      }
    } catch {
      failures += 1;
    }
  }
  return { failures };
}

const sanitizedActivity = (activity, now) => {
  if (!activity?.lastSeen) return { lastSeen: null, activeMonth: activity?.activeMonth || "" };
  const value = new Date(activity.lastSeen);
  if (Number.isNaN(value.getTime()) || value.getTime() > now.getTime() + 5 * 60 * 1000) {
    return { lastSeen: null, activeMonth: "" };
  }
  return { lastSeen: value.toISOString(), activeMonth: activity.activeMonth || "" };
};

export class StatisticsScheduler {
  constructor({
    authManager,
    statisticsConfig = config.statistics,
    workerIdentity = {
      webId: config.workerWebId,
      oidcIssuer: config.workerOidcIssuer,
      clientId: config.workerClientId,
      clientSecret: config.workerClientSecret,
    },
  } = {}) {
    this.authManager = authManager;
    this.config = statisticsConfig;
    this.workerIdentity = workerIdentity;
    this.timer = null;
    this.initialTimer = null;
    this.running = false;
    this.health = defaultHealth(Boolean(this.config?.enabled));
  }

  getHealth() {
    return { ...this.health };
  }

  validateConfiguration() {
    const fail = () => {
      throw new StatisticsConfigurationError("Statistics configuration is incomplete.");
    };
    if (!this.config?.podBaseUrl) fail();
    if (Buffer.byteLength(String(this.config?.hmacSecret || ""), "utf8") < 32) fail();
    if (!Array.isArray(this.config?.registries) || !this.config.registries.length) fail();
    if (!Array.isArray(this.config?.adminWebIds) || !this.config.adminWebIds.length) fail();
    if (this.config?.eventSourcesConfigurationValid === false) fail();
    if (
      !this.config?.activityResourcePath ||
      normalizeRelativeResourcePath(this.config.activityResourcePath) !==
        this.config.activityResourcePath
    ) {
      fail();
    }
    if (typeof this.authManager?.runWithServiceFetch !== "function") fail();
    if (
      !this.workerIdentity?.webId ||
      !this.workerIdentity?.oidcIssuer ||
      !this.workerIdentity?.clientId ||
      !this.workerIdentity?.clientSecret
    ) {
      fail();
    }
    const configuredStatisticsUrls = statisticsUrls(this.config.podBaseUrl);
    const resolvedEventSources = resolveStatisticsEventSources(
      this.config,
      configuredStatisticsUrls
    );
    let resolvedSurveyEventSources;
    try {
      resolvedSurveyEventSources = deriveSurveyEventSources(resolvedEventSources);
    } catch {
      fail();
    }
    const legacyDownloadsUrl = configuredStatisticsUrls.downloads;
    if (
      (this.config.eventSources || []).some(
        (source) =>
          String(source?.id || "").trim().toLowerCase() === "legacy" ||
          `${String(source?.url || "").replace(/\/+$/, "")}/` ===
            legacyDownloadsUrl
      )
    ) {
      fail();
    }
    for (const source of this.config.eventSources || []) {
      const id = String(source?.id || "").trim();
      const expectedUrl = `${configuredStatisticsUrls.events}catalog-instances/${encodeURIComponent(
        id
      )}/downloads/`;
      if (source?.url !== expectedUrl) fail();
    }
    if (!resolvedEventSources.length) fail();
    for (const value of [
      this.config.podBaseUrl,
      this.workerIdentity.webId,
      this.workerIdentity.oidcIssuer,
      ...this.config.adminWebIds,
      ...this.config.registries.map((registry) => registry?.url),
      ...resolvedEventSources.map((source) => source?.url),
      ...resolvedSurveyEventSources.map((source) => source?.url),
    ]) {
      if (!isSafeStatisticsHttpUrl(value)) fail();
    }
    const registryIds = this.config.registries.map((registry) =>
      String(registry?.id || "").trim()
    );
    if (registryIds.some((id) => !id) || new Set(registryIds).size !== registryIds.length) {
      fail();
    }
    const eventSourceIds = resolvedEventSources.map((source) =>
      String(source?.id || "").trim()
    );
    if (
      eventSourceIds.some((id) => !isValidStatisticsEventSourceId(id)) ||
      new Set(eventSourceIds).size !== eventSourceIds.length
    ) {
      fail();
    }
    if (
      resolvedEventSources.some(
        (source) =>
          !isStatisticsUrlWithinBase(
            source.url,
            configuredStatisticsUrls.events
          )
      )
    ) {
      fail();
    }
    if (
      resolvedSurveyEventSources.some(
        (source) =>
          !isStatisticsUrlWithinBase(
            source.url,
            configuredStatisticsUrls.events
          )
      )
    ) {
      fail();
    }
    try {
      new Intl.DateTimeFormat("en", { timeZone: this.config.timezone }).format();
    } catch {
      fail();
    }
  }

  start() {
    if (!this.config?.enabled || this.timer) return;
    try {
      this.validateConfiguration();
    } catch {
      this.health = {
        ...this.health,
        ok: false,
        status: "misconfigured",
        lastError: "Statistics configuration is incomplete.",
      };
      return;
    }
    const intervalMs = this.config.refreshIntervalMinutes * 60 * 1000;
    this.timer = setInterval(() => {
      this.run().catch(() => {
        // Health exposes the failure without logging member-related URLs.
      });
    }, intervalMs);
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      this.run().catch(() => {
        // Health exposes the failure without logging member-related URLs.
      });
    }, 5000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.initialTimer) clearTimeout(this.initialTimer);
    this.timer = null;
    this.initialTimer = null;
  }

  async run() {
    if (!this.config?.enabled) return this.getHealth();
    if (this.running) return this.getHealth();
    this.running = true;
    const started = new Date();
    this.health = {
      ...this.health,
      running: true,
      status: "running",
      lastStartedAt: started.toISOString(),
      lastError: null,
    };
    try {
      this.validateConfiguration();
      const result = await this.authManager.runWithServiceFetch(
        (serviceFetch) =>
          this.aggregate(withTimeout(serviceFetch, this.config.requestTimeoutMs), started),
        { retryOnAuthError: true }
      );
      const completed = new Date();
      this.health = {
        ...this.health,
        ok: true,
        running: false,
        status: result.partialErrorCount ? "partial" : "ok",
        lastCompletedAt: completed.toISOString(),
        lastSuccessAt: completed.toISOString(),
        durationMs: completed.getTime() - started.getTime(),
        registryCount: result.registryCount,
        accountCount: result.accountCount,
        partialErrorCount: result.partialErrorCount,
        lastError: null,
      };
      return this.getHealth();
    } catch (error) {
      const completed = new Date();
      this.health = {
        ...this.health,
        ok: false,
        running: false,
        status:
          error instanceof StatisticsConfigurationError ? "misconfigured" : "error",
        lastCompletedAt: completed.toISOString(),
        durationMs: completed.getTime() - started.getTime(),
        lastError:
          error instanceof StatisticsConfigurationError
            ? "Statistics configuration is incomplete."
            : "Statistics aggregation failed.",
      };
      throw error;
    } finally {
      this.running = false;
    }
  }

  async aggregate(fetch, started) {
    const now = new Date();
    const currentMonth = monthInTimezone(now, this.config.timezone);
    const monthsToKeep = retainedMonths(currentMonth, this.config.retentionMonths);
    const configuredUrls = statisticsUrls(this.config.podBaseUrl);
    const eventSources = resolveStatisticsEventSources(this.config, configuredUrls);
    const surveyEventSources = deriveSurveyEventSources(eventSources);
    const includesLegacyDownloads = eventSources.some(
      (source) =>
        source.url === configuredUrls.downloads && source.appendEnabled
    );
    const urls = await ensureStatisticsContainers(this.config.podBaseUrl, fetch, {
      includeLegacyDownloads: includesLegacyDownloads,
    });
    await reconcileStatisticsAcl(
      this.config.podBaseUrl,
      fetch,
      this.workerIdentity.webId,
      this.config.adminWebIds,
      { includeLegacyDownloads: includesLegacyDownloads }
    );
    const partialErrors = [];
    for (const source of eventSources) {
      if (source.url === configuredUrls.downloads) continue;
      try {
        await ensureEventSourceContainers(this.config.podBaseUrl, [source], fetch);
      } catch (error) {
        partialErrors.push(
          makePartialError("event-source-provision", source.id, error, [source.url])
        );
      }
      try {
        await reconcileEventSourceAcl([source], fetch, this.workerIdentity.webId);
      } catch (error) {
        partialErrors.push(
          makePartialError("event-source-acl", source.id, error, [source.url])
        );
      }
    }
    for (const source of surveyEventSources) {
      try {
        await ensureEventSourceContainers(this.config.podBaseUrl, [source], fetch);
      } catch (error) {
        partialErrors.push(
          makePartialError("survey-source-provision", source.id, error, [source.url])
        );
      }
      try {
        await reconcileEventSourceAcl([source], fetch, this.workerIdentity.webId);
      } catch (error) {
        partialErrors.push(
          makePartialError("survey-source-acl", source.id, error, [source.url])
        );
      }
    }

    const savedState =
      (await readJson(urls.aggregationState, fetch, {
        schemaVersion: STATISTICS_SCHEMA_VERSION,
        activityMonths: {},
        downloads: {},
        surveys: {},
      })) || {};
    const downloadState = normalizeDownloadState(savedState.downloads, {
      legacySourceId: "legacy",
      legacySourceLabel: "Legacy",
    });
    const surveyState = normalizeSurveyState(savedState.surveys);
    const activityMonths =
      savedState.activityMonths && typeof savedState.activityMonths === "object"
        ? { ...savedState.activityMonths }
        : {};
    const malformedEvents = normalizeMalformedEventState(
      savedState.malformedEvents,
      now
    );
    const malformedSurveyEvents = normalizeMalformedEventState(
      savedState.malformedSurveyEvents,
      now
    );
    const registries = [];
    const registryMembers = new Map();
    const uniqueWebIds = new Set();

    for (const registry of this.config.registries) {
      try {
        let invalidEntryCount = 0;
        const members = await listRegistryMembers(registry.url, fetch, {
          onEntryError: () => {
            invalidEntryCount += 1;
          },
        });
        const uniqueMembers = Array.from(new Set(members));
        registryMembers.set(registry.id, uniqueMembers);
        uniqueMembers.forEach((webId) => uniqueWebIds.add(webId));
        const errors = [];
        const entryDiagnostic = buildRegistryEntryDiagnostic(
          registry.id,
          invalidEntryCount
        );
        if (entryDiagnostic) {
          errors.push(entryDiagnostic.message);
          partialErrors.push(entryDiagnostic.partialError);
        }
        registries.push({
          ...registry,
          rawMemberCount: uniqueMembers.length,
          errors,
        });
      } catch (error) {
        registryMembers.set(registry.id, []);
        const partial = makePartialError("registry", registry.id, error);
        partialErrors.push(partial);
        registries.push({ ...registry, rawMemberCount: 0, errors: [partial.message] });
      }
    }

    const memberStats = new Map();
    const catalogItems = new Map();
    const unsafeMemberWebIds = new Set();
    for (const webId of uniqueWebIds) {
      const pseudonym = pseudonymizeWebId(
        webId,
        this.config.hmacSecret,
        this.config.hmacVersion
      );
      let discovered = null;
      try {
        discovered = await discoverMemberResources(
          webId,
          fetch,
          this.config.activityResourcePath
        );
      } catch (error) {
        if (error instanceof UnsafeStatisticsUrlError) {
          unsafeMemberWebIds.add(webId);
        }
        partialErrors.push(
          makePartialError("member-discovery", pseudonym, error, [webId, documentUrl(webId)])
        );
      }
      if (unsafeMemberWebIds.has(webId)) continue;

      let activity = { lastSeen: null, activeMonth: "" };
      if (discovered) {
        try {
          activity = sanitizedActivity(await loadActivity(discovered.activityUrl, fetch), now);
        } catch (error) {
          partialErrors.push(
            makePartialError("activity", pseudonym, error, [
              webId,
              documentUrl(webId),
              discovered.podRoot,
              discovered.activityUrl,
            ])
          );
        }
      }
      memberStats.set(webId, { id: pseudonym, ...activity });

      if (discovered) {
        try {
          const catalog = await loadCatalogItems(
            discovered.catalogResourceUrl,
            discovered.podRoot,
            fetch
          );
          catalog.items.forEach((item) => catalogItems.set(item.key, item));
          catalog.errors.forEach(({ error }) => {
            partialErrors.push(
              makePartialError("catalog-item", pseudonym, error, [
                webId,
                documentUrl(webId),
                discovered.podRoot,
                discovered.catalogResourceUrl,
              ])
            );
          });
        } catch (error) {
          partialErrors.push(
            makePartialError("catalog", pseudonym, error, [
              webId,
              documentUrl(webId),
              discovered.podRoot,
              discovered.catalogResourceUrl,
            ])
          );
        }
      }
    }
    if (unsafeMemberWebIds.size) {
      unsafeMemberWebIds.forEach((webId) => {
        uniqueWebIds.delete(webId);
        memberStats.delete(webId);
      });
      registryMembers.forEach((members, registryId) => {
        registryMembers.set(
          registryId,
          members.filter((webId) => !unsafeMemberWebIds.has(webId))
        );
      });
    }

    const eventSourceListings = await collectEventSourceListings(
      eventSources,
      fetch
    );
    const listingsBySource = new Map(
      eventSourceListings.map((listing) => [listing.source.id, listing])
    );
    for (const listing of eventSourceListings) {
      const { source } = listing;
      if (!listing.available) {
        partialErrors.push(
          makePartialError("download-events", source.id, listing.error, [source.url])
        );
        continue;
      }
      if (listing.unsafeReferenceCount) {
        partialErrors.push({
          scope: "download-events",
          source: source.id,
          message: `${listing.unsafeReferenceCount} unsafe event references were ignored.`,
        });
      }
      for (const resourceUrl of listing.resources) {
        try {
          const event = await loadCatalogEvent(resourceUrl, fetch);
          if (!isIngestibleCatalogEventType(event.eventType)) {
            throw new Error("Catalog eventType is not supported.");
          }
          if (new Date(event.occurredAt).getTime() > now.getTime() + 5 * 60 * 1000) {
            throw new Error("Catalog event occurredAt is in the future.");
          }
          const result = recordDownloadEvent(
            downloadState,
            {
              ...event,
              sourceId: source.id,
              sourceLabel: source.label,
            },
            this.config.timezone
          );
          if (result.conflict) {
            partialErrors.push({
              scope: "download-event-conflict",
              source: source.id,
              message: "An event ID was reused with a different payload.",
            });
          }
          delete malformedEvents[resourceUrl];
        } catch (error) {
          malformedEvents[resourceUrl] = {
            firstSeenAt:
              malformedEvents[resourceUrl]?.firstSeenAt || now.toISOString(),
            sourceId: source.id,
          };
          partialErrors.push(
            makePartialError("download-event", source.id, error, [resourceUrl])
          );
        }
      }
    }
    Object.entries(malformedEvents).forEach(([resourceUrl, record]) => {
      const listing = listingsBySource.get(sourceIdFromRecord(record));
      if (listing?.available && !listing.resources.has(resourceUrl)) {
        delete malformedEvents[resourceUrl];
      }
    });

    const surveyEventSourceListings = await collectEventSourceListings(
      surveyEventSources,
      fetch
    );
    const surveyListingsBySource = new Map(
      surveyEventSourceListings.map((listing) => [listing.source.id, listing])
    );
    for (const listing of surveyEventSourceListings) {
      const { source } = listing;
      if (!listing.available) {
        partialErrors.push(
          makePartialError("survey-events", source.id, listing.error, [source.url])
        );
        continue;
      }
      if (listing.unsafeReferenceCount) {
        partialErrors.push({
          scope: "survey-events",
          source: source.id,
          message: `${listing.unsafeReferenceCount} unsafe event references were ignored.`,
        });
      }
      for (const resourceUrl of listing.resources) {
        try {
          const event = await loadCatalogSurveyEvent(resourceUrl, fetch);
          if (
            new Date(event.occurredAt).getTime() >
            now.getTime() + 5 * 60 * 1000
          ) {
            throw new Error("Catalog survey occurredAt is in the future.");
          }
          const result = recordSurveyEvent(
            surveyState,
            {
              ...event,
              sourceId: source.id,
              sourceLabel: source.label,
            },
            this.config.timezone
          );
          if (!result.added && !result.duplicate) {
            throw new Error("Catalog survey event is invalid.");
          }
          if (result.conflict) {
            partialErrors.push({
              scope: "survey-event-conflict",
              source: source.id,
              message: "A survey event ID was reused with a different payload.",
            });
          }
          delete malformedSurveyEvents[resourceUrl];
        } catch (error) {
          malformedSurveyEvents[resourceUrl] = {
            firstSeenAt:
              malformedSurveyEvents[resourceUrl]?.firstSeenAt || now.toISOString(),
            sourceId: source.id,
          };
          partialErrors.push(
            makePartialError("survey-event", source.id, error, [resourceUrl])
          );
        }
      }
    }
    Object.entries(malformedSurveyEvents).forEach(([resourceUrl, record]) => {
      const listing = surveyListingsBySource.get(sourceIdFromRecord(record));
      if (listing?.available && !listing.resources.has(resourceUrl)) {
        delete malformedSurveyEvents[resourceUrl];
      }
    });
    pruneDownloadState(downloadState, monthsToKeep, this.config.timezone);
    pruneSurveyState(surveyState, monthsToKeep, this.config.timezone);

    const isActive = (member) =>
      Boolean(member.lastSeen) &&
      (member.activeMonth === currentMonth ||
        monthInTimezone(member.lastSeen, this.config.timezone) === currentMonth);
    const activeWebIds = new Set(
      Array.from(memberStats.entries())
        .filter(([, member]) => isActive(member))
        .map(([webId]) => webId)
    );

    const registrySnapshots = registries.map((registry) => {
      const members = (registryMembers.get(registry.id) || [])
        .map((webId) => memberStats.get(webId))
        .filter(Boolean)
        .map((member) => ({ id: member.id, lastSeen: member.lastSeen || null }))
        .sort((left, right) => left.id.localeCompare(right.id));
      const activeUsers = (registryMembers.get(registry.id) || []).filter((webId) =>
        activeWebIds.has(webId)
      ).length;
      return {
        id: registry.id,
        label: registry.label,
        url: registry.url,
        memberCount: members.length,
        activeUsers,
        activeRate: rate(activeUsers, members.length),
        members,
        errors: registry.errors,
      };
    });

    const totals = {
      uniqueAccounts: uniqueWebIds.size,
      activeUsers: activeWebIds.size,
      activeRate: rate(activeWebIds.size, uniqueWebIds.size),
    };
    activityMonths[currentMonth] = {
      activeUsers: totals.activeUsers,
      uniqueAccounts: totals.uniqueAccounts,
      activeRate: totals.activeRate,
    };
    Object.keys(activityMonths).forEach((month) => {
      if (!monthsToKeep.includes(month)) delete activityMonths[month];
    });
    const activity = {
      monthly: monthsToKeep.map((month) => ({
        month,
        activeUsers: activityMonths[month]?.activeUsers || 0,
        uniqueAccounts: activityMonths[month]?.uniqueAccounts || 0,
        activeRate: activityMonths[month]?.activeRate || 0,
      })),
    };
    const downloadSourceMetadata = eventSources.map(({ id, label, legacy }) => ({
      id,
      label,
      legacy,
    }));
    const downloads = downloadsSnapshot(
      downloadState,
      monthsToKeep,
      downloadSourceMetadata
    );
    const surveySourceMetadata = surveyEventSources.map(({ id, label }) => ({
      id,
      label,
    }));
    const survey = surveySnapshot(
      surveyState,
      monthsToKeep,
      surveySourceMetadata
    );
    const catalog = catalogSummary(Array.from(catalogItems.values()));
    const completedAt = new Date();
    const snapshot = {
      schemaVersion: STATISTICS_SCHEMA_VERSION,
      generatedAt: completedAt.toISOString(),
      timezone: this.config.timezone,
      month: currentMonth,
      pseudonymVersion: this.config.hmacVersion,
      totals,
      registries: registrySnapshots,
      activity,
      downloads,
      survey,
      catalog,
      partialErrors,
      run: {
        startedAt: started.toISOString(),
        completedAt: completedAt.toISOString(),
        durationMs: completedAt.getTime() - started.getTime(),
        status: partialErrors.length ? "partial" : "ok",
      },
    };
    const monthlySnapshot = {
      schemaVersion: STATISTICS_SCHEMA_VERSION,
      generatedAt: snapshot.generatedAt,
      timezone: snapshot.timezone,
      month: currentMonth,
      totals,
      registries: registrySnapshots.map(({ members: _members, errors: _errors, ...registry }) =>
        registry
      ),
      activity: { monthly: activity.monthly.filter((entry) => entry.month === currentMonth) },
      downloads: downloadsSnapshot(
        downloadState,
        [currentMonth],
        downloadSourceMetadata
      ),
      survey: surveySnapshot(
        surveyState,
        [currentMonth],
        surveySourceMetadata
      ),
      catalog,
      partialErrorCount: partialErrors.length,
      run: snapshot.run,
    };
    const nextState = {
      schemaVersion: STATISTICS_SCHEMA_VERSION,
      updatedAt: completedAt.toISOString(),
      activityMonths,
      downloads: downloadState,
      surveys: surveyState,
      malformedEvents,
      malformedSurveyEvents,
      eventSources: downloadSourceMetadata,
      surveyEventSources: surveySourceMetadata,
    };

    await putJsonAtomic(urls.aggregationState, fetch, nextState);
    await putJsonAtomic(`${urls.months}${currentMonth}.json`, fetch, monthlySnapshot);
    await putJsonAtomic(urls.current, fetch, snapshot);

    const cutoff = now.getTime() - this.config.rawEventRetentionDays * 86400000;
    let stateCleanupChanged = false;
    const cleanupFailures = {
      rawEvents: 0,
      malformedEvents: 0,
      monthlySnapshots: 0,
      stateWrites: 0,
    };
    const processedCleanup = await cleanupProcessedEventLocations({
      downloadState,
      listingsBySource,
      fetch,
      cutoff,
      monthsToKeep,
      timezone: this.config.timezone,
    });
    const surveyProcessedCleanup = await cleanupProcessedEventLocations({
      downloadState: surveyState,
      listingsBySource: surveyListingsBySource,
      fetch,
      cutoff,
      monthsToKeep,
      timezone: this.config.timezone,
    });
    stateCleanupChanged =
      processedCleanup.changed || surveyProcessedCleanup.changed;
    cleanupFailures.rawEvents =
      processedCleanup.failures + surveyProcessedCleanup.failures;
    const malformedCleanup = await cleanupMalformedEventResources({
      malformedEvents,
      listingsBySource,
      fetch,
      cutoff,
    });
    const malformedSurveyCleanup = await cleanupMalformedEventResources({
      malformedEvents: malformedSurveyEvents,
      listingsBySource: surveyListingsBySource,
      fetch,
      cutoff,
    });
    stateCleanupChanged =
      stateCleanupChanged ||
      malformedCleanup.changed ||
      malformedSurveyCleanup.changed;
    cleanupFailures.malformedEvents =
      malformedCleanup.failures + malformedSurveyCleanup.failures;
    try {
      const monthlyResources = await listContainerResources(urls.months, fetch);
      const result = await reconcileMonthlySnapshots({
        resourceUrls: monthlyResources,
        monthsToKeep,
        currentMonth,
        fetch,
      });
      cleanupFailures.monthlySnapshots += result.failures;
    } catch {
      // Snapshot retention is best effort after the current snapshot was committed.
      cleanupFailures.monthlySnapshots += 1;
    }
    if (stateCleanupChanged) {
      nextState.updatedAt = new Date().toISOString();
      try {
        await putJsonAtomic(urls.aggregationState, fetch, nextState);
      } catch {
        // Persisted processed IDs still prevent double counting on the next run.
        cleanupFailures.stateWrites += 1;
      }
    }

    const cleanupPartialErrors = buildCleanupPartialErrors(cleanupFailures);
    partialErrors.push(...cleanupPartialErrors);
    if (cleanupPartialErrors.length) {
      snapshot.run.status = "partial";
      monthlySnapshot.partialErrorCount = partialErrors.length;
      try {
        await putJsonAtomic(`${urls.months}${currentMonth}.json`, fetch, monthlySnapshot);
        await putJsonAtomic(urls.current, fetch, snapshot);
      } catch {
        // Health still reports the generic partial result if snapshot refresh fails.
      }
    }

    return {
      registryCount: registrySnapshots.length,
      accountCount: totals.uniqueAccounts,
      partialErrorCount: partialErrors.length,
    };
  }
}

function documentUrl(url) {
  return String(url || "").split("#", 1)[0];
}
