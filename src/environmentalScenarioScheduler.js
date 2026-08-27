import { createHash, randomUUID } from "node:crypto";
import { config, isValidStatisticsEventSourceId } from "./config.js";
import {
  aggregateEnvironmentalContributions,
  aggregateGeometryRevision,
  aggregateRevision,
  InvalidEnvironmentalScenarioError,
  limitPublicEnvironmentalRoutes,
  parseEnvironmentalScenarioBundle,
} from "./environmentalScenarioModel.js";
import {
  buildEnvironmentalAccessRequest,
  environmentalRequestSlug,
  InvalidEnvironmentalMarkerError,
  normalizeEnvironmentalContainerUrl,
  normalizeEnvironmentalResourceUrl,
  parseEnvironmentalMarker,
  readResponseTextLimited,
  resolveEnvironmentalOwnerInbox,
} from "./environmentalScenarioSource.js";
import { listRegistryMembers } from "./solidConnections.js";
import { discoverMemberResources } from "./statisticsSources.js";

const COMBINED_DATASPACE = "";
const REGISTRY_DISCOVERY_CONCURRENCY = 4;
const REGISTRY_ENTRY_CONCURRENCY = 8;
const PROFILE_DISCOVERY_CONCURRENCY = 8;

const emptyPublicState = (status = "idle", now = new Date()) => ({
  schemaVersion: 2,
  revision: null,
  geometryRevision: null,
  status,
  updatedAt: now.toISOString(),
  routes: null,
});

class EnvironmentalConfigurationError extends Error {}

const responseError = (status) => {
  const error = new Error("Environmental scenario request failed.");
  error.status = status;
  return error;
};

const fetchWithTimeout = async (fetch, url, options, timeoutMs) => {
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

const isRedirect = (response) => response.status >= 300 && response.status < 400;
const donorKeyForWebId = (webId) =>
  createHash("sha256").update(String(webId)).digest("hex");

const mapWithBoundedConcurrency = async (items, concurrency, action) => {
  const values = [...items];
  const results = new Array(values.length);
  let nextIndex = 0;
  const workerCount = Math.min(
    values.length,
    Math.max(1, Math.floor(Number(concurrency) || 1))
  );
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < values.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await action(values[index], index);
      }
    })
  );
  return results;
};

const sourceForMember = (ownerWebId, podRoot, dataspaceIds) => {
  const root = normalizeEnvironmentalContainerUrl(podRoot);
  if (!root) return null;
  const markerUrl = normalizeEnvironmentalResourceUrl(
    new URL("solid-tours/public/current-run.json", root).href
  );
  const dataUrlPrefix = normalizeEnvironmentalContainerUrl(
    new URL("solid-tours/runs/", root).href
  );
  const rootUrl = new URL(root);
  if (
    !markerUrl ||
    !dataUrlPrefix ||
    new URL(markerUrl).origin !== rootUrl.origin ||
    new URL(dataUrlPrefix).origin !== rootUrl.origin ||
    !new URL(markerUrl).pathname.startsWith(rootUrl.pathname) ||
    !new URL(dataUrlPrefix).pathname.startsWith(rootUrl.pathname)
  ) {
    return null;
  }
  return {
    donorKey: donorKeyForWebId(ownerWebId),
    ownerWebId,
    markerUrl,
    dataUrlPrefix,
    dataspaceIds: [...new Set(dataspaceIds)].sort(),
  };
};

const statePriority = [
  "waiting-for-consent",
  "invalid",
  "revoked",
  "unavailable",
  "idle",
];

export class EnvironmentalScenarioScheduler {
  constructor({
    store,
    authManager,
    scenarioConfig = config.environmentalScenario,
    workerIdentity = {
      webId: config.workerWebId,
      oidcIssuer: config.workerOidcIssuer,
      clientId: config.workerClientId,
      clientSecret: config.workerClientSecret,
    },
    publicFetch = globalThis.fetch,
    now = () => new Date(),
  } = {}) {
    this.store = store;
    this.authManager = authManager;
    this.config = scenarioConfig;
    this.workerIdentity = workerIdentity;
    this.publicFetch = publicFetch;
    this.now = now;
    this.timer = null;
    this.initialTimer = null;
    this.running = false;
    this.sources = new Map();
    this.contributions = new Map();
    this.sourceStatuses = new Map();
    this.publicStates = new Map([
      [COMBINED_DATASPACE, emptyPublicState("idle", this.now())],
    ]);
    this.lastErrorCode = "";
  }

  hasRegistryDiscovery() {
    return Array.isArray(this.config?.registries) && this.config.registries.length > 0;
  }

  validateConfiguration() {
    const fail = () => {
      throw new EnvironmentalConfigurationError(
        "Environmental scenario configuration is incomplete."
      );
    };
    if (!this.store || typeof this.store.activateEnvironmentalRun !== "function") fail();
    if (!this.authManager || typeof this.authManager.runWithServiceFetch !== "function") {
      fail();
    }
    const workerWebId = normalizeEnvironmentalResourceUrl(
      this.workerIdentity?.webId,
      { allowHash: true }
    );
    if (
      !workerWebId ||
      !this.workerIdentity?.oidcIssuer ||
      !this.workerIdentity?.clientId ||
      !this.workerIdentity?.clientSecret ||
      typeof this.publicFetch !== "function"
    ) {
      fail();
    }
    if (this.hasRegistryDiscovery()) {
      for (const registry of this.config.registries) {
        if (
          !isValidStatisticsEventSourceId(registry?.id) ||
          !normalizeEnvironmentalContainerUrl(registry?.url)
        ) {
          fail();
        }
      }
      return;
    }
    const markerUrl = normalizeEnvironmentalResourceUrl(this.config?.markerUrl);
    const dataUrlPrefix = normalizeEnvironmentalContainerUrl(
      this.config?.dataUrlPrefix
    );
    const ownerWebId = normalizeEnvironmentalResourceUrl(
      this.config?.ownerWebId,
      { allowHash: true }
    );
    if (!markerUrl || !dataUrlPrefix || !ownerWebId) fail();
    const ownerOrigin = new URL(ownerWebId).origin;
    if (
      new URL(markerUrl).origin !== ownerOrigin ||
      new URL(dataUrlPrefix).origin !== ownerOrigin
    ) {
      fail();
    }
  }

  getPublicState(dataspaceId = COMBINED_DATASPACE) {
    const requested = String(dataspaceId || "").trim();
    if (requested && !isValidStatisticsEventSourceId(requested)) {
      return emptyPublicState("idle", this.now());
    }
    return structuredClone(
      this.publicStates.get(requested) || emptyPublicState("idle", this.now())
    );
  }

  getHealth() {
    return {
      enabled: Boolean(this.config?.enabled),
      running: this.running,
      status: this.getPublicState().status,
      discoveryMode: this.hasRegistryDiscovery() ? "registries" : "legacy",
      lastErrorCode: this.lastErrorCode || null,
    };
  }

  failClosedPublicStates(status = "unavailable") {
    const dataspaceIds = new Set([
      COMBINED_DATASPACE,
      ...this.publicStates.keys(),
    ]);
    for (const source of this.sources.values()) {
      source.dataspaceIds.forEach((id) => dataspaceIds.add(id));
    }
    for (const contribution of this.contributions.values()) {
      contribution.dataspaceIds.forEach((id) => dataspaceIds.add(id));
    }
    const now = this.now();
    this.publicStates = new Map(
      [...dataspaceIds].map((id) => [id, emptyPublicState(status, now)])
    );
  }

  start() {
    if (!this.config?.enabled || this.timer) return;
    try {
      this.validateConfiguration();
    } catch {
      this.lastErrorCode = "misconfigured";
      this.failClosedPublicStates();
      return;
    }
    const intervalMs = this.config.pollSeconds * 1000;
    this.timer = setInterval(() => {
      this.run().catch(() => console.error("Environmental scenario refresh failed."));
    }, intervalMs);
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      this.run().catch(() =>
        console.error("Initial environmental scenario refresh failed.")
      );
    }, 3000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.initialTimer) clearTimeout(this.initialTimer);
    this.timer = null;
    this.initialTimer = null;
  }

  legacySource() {
    return {
      donorKey: "legacy",
      ownerWebId: normalizeEnvironmentalResourceUrl(this.config.ownerWebId, {
        allowHash: true,
      }),
      markerUrl: normalizeEnvironmentalResourceUrl(this.config.markerUrl),
      dataUrlPrefix: normalizeEnvironmentalContainerUrl(this.config.dataUrlPrefix),
      dataspaceIds: ["legacy"],
    };
  }

  async discoverSources() {
    if (!this.hasRegistryDiscovery()) {
      return { sources: new Map([["legacy", this.legacySource()]]), complete: true };
    }
    const sources = new Map();
    let complete = true;
    await this.authManager.runWithServiceFetch(
      async (solidFetch) => {
        const timedFetch = (input, options = {}) =>
          fetchWithTimeout(
            solidFetch,
            input,
            options,
            this.config.requestTimeoutMs
          );
        const registryResults = await mapWithBoundedConcurrency(
          this.config.registries,
          REGISTRY_DISCOVERY_CONCURRENCY,
          async (registry) => {
            let entryError = false;
            try {
              const members = await listRegistryMembers(registry.url, timedFetch, {
                concurrency: REGISTRY_ENTRY_CONCURRENCY,
                onEntryError: () => {
                  entryError = true;
                },
              });
              if (entryError) complete = false;
              return { registry, members };
            } catch {
              complete = false;
              return { registry, members: [] };
            }
          }
        );

        const memberDataspaces = new Map();
        for (const { registry, members } of registryResults) {
          for (const ownerWebId of members) {
            const ids = memberDataspaces.get(ownerWebId) || new Set();
            ids.add(registry.id);
            memberDataspaces.set(ownerWebId, ids);
          }
        }

        const profiles = await mapWithBoundedConcurrency(
          memberDataspaces.entries(),
          PROFILE_DISCOVERY_CONCURRENCY,
          async ([ownerWebId, dataspaceIds]) => {
            try {
              const resources = await discoverMemberResources(
                ownerWebId,
                timedFetch
              );
              return { ownerWebId, dataspaceIds: [...dataspaceIds], resources };
            } catch {
              complete = false;
              return { ownerWebId, dataspaceIds: [...dataspaceIds], resources: null };
            }
          }
        );
        for (const { ownerWebId, dataspaceIds, resources } of profiles) {
          if (!resources?.podRoot) continue;
          const source = sourceForMember(
            ownerWebId,
            resources.podRoot,
            dataspaceIds
          );
          if (source) sources.set(source.donorKey, source);
        }
      },
      { retryOnAuthError: true }
    );
    return { sources, complete };
  }

  reconcileSources(discovered, complete) {
    const next = complete ? new Map() : new Map(this.sources);
    for (const [donorKey, source] of discovered) {
      const prior = next.get(donorKey);
      next.set(
        donorKey,
        !complete && prior
          ? {
              ...source,
              dataspaceIds: [
                ...new Set([...prior.dataspaceIds, ...source.dataspaceIds]),
              ].sort(),
            }
          : source
      );
    }
    if (complete) {
      for (const donorKey of this.sources.keys()) {
        if (discovered.has(donorKey)) continue;
        this.store.archiveActiveEnvironmentalRun(
          "registry-member-missing",
          donorKey
        );
        this.contributions.delete(donorKey);
        this.sourceStatuses.delete(donorKey);
      }
    }
    this.sources = next;
  }

  async run() {
    if (!this.config?.enabled || this.running) return this.getPublicState();
    this.running = true;
    try {
      this.validateConfiguration();
      const discovery = await this.discoverSources();
      this.reconcileSources(discovery.sources, discovery.complete);
      for (const source of this.sources.values()) {
        try {
          await this.processSource(source);
        } catch (error) {
          this.contributions.delete(source.donorKey);
          const invalid =
            error instanceof InvalidEnvironmentalMarkerError ||
            error instanceof InvalidEnvironmentalScenarioError;
          this.sourceStatuses.set(source.donorKey, invalid ? "invalid" : "unavailable");
          this.lastErrorCode = error?.code || "refresh-failed";
        }
      }
      this.rebuildPublicStates();
      return this.getPublicState();
    } catch (error) {
      this.lastErrorCode = error?.code || "discovery-failed";
      this.failClosedPublicStates();
      return this.getPublicState();
    } finally {
      this.running = false;
    }
  }

  async loadMarker(source) {
    const response = await fetchWithTimeout(
      this.publicFetch,
      source.markerUrl,
      {
        method: "GET",
        cache: "no-store",
        headers: { Accept: "application/json", "Cache-Control": "no-cache" },
      },
      this.config.requestTimeoutMs
    );
    if (response.status === 404 || response.status === 410) {
      return { missing: true, marker: null };
    }
    if (!response.ok || isRedirect(response)) throw responseError(response.status);
    const text = await readResponseTextLimited(response, 32_768);
    return {
      missing: false,
      marker: parseEnvironmentalMarker(text, {
        dataUrlPrefix: source.dataUrlPrefix,
      }),
    };
  }

  async verifyResourceIsRestricted(url) {
    const response = await fetchWithTimeout(
      this.publicFetch,
      url,
      {
        method: "GET",
        cache: "no-store",
        headers: {
          Accept: "application/geo+json, application/json",
          "Cache-Control": "no-cache",
          Range: "bytes=0-0",
        },
      },
      this.config.requestTimeoutMs
    );
    try {
      await response.body?.cancel();
    } catch {
      // Best effort only.
    }
    if (response.status === 401 || response.status === 403) return true;
    if (response.status === 404 || response.status === 410) return false;
    if (response.ok || isRedirect(response)) {
      throw new InvalidEnvironmentalScenarioError(
        response.ok ? "resource-is-public" : "resource-redirected"
      );
    }
    throw responseError(response.status);
  }

  async authenticatedScenarioFetch(source, run) {
    const cached = this.contributions.get(source.donorKey);
    return this.authManager.runWithServiceFetch(
      async (solidFetch) => {
        const headers = {
          Accept: "application/geo+json, application/json",
          "Cache-Control": "no-cache",
        };
        if (cached?.scenarioRunId === run.scenarioRunId && cached.etag) {
          headers["If-None-Match"] = cached.etag;
        }
        const response = await fetchWithTimeout(
          solidFetch,
          run.distributionUrl,
          { method: "GET", cache: "no-store", headers },
          this.config.requestTimeoutMs
        );
        if (response.status === 401) throw responseError(401);
        return response;
      },
      { retryOnAuthError: true }
    );
  }

  setSourceStatus(source, status) {
    this.sourceStatuses.set(source.donorKey, status);
  }

  async processSource(source) {
    const markerResult = await this.loadMarker(source);
    if (markerResult.missing || markerResult.marker.status === "reset") {
      this.store.archiveActiveEnvironmentalRun(
        markerResult.missing ? "marker-missing" : "marker-reset",
        source.donorKey
      );
      this.contributions.delete(source.donorKey);
      this.setSourceStatus(source, "idle");
      return;
    }
    const marker = markerResult.marker;
    const activation = this.store.activateEnvironmentalRun({
      ...marker,
      donorKey: source.donorKey,
      dataspaceIds: source.dataspaceIds,
      requestId: randomUUID(),
    });
    if (activation.outcome === "replay") {
      this.contributions.delete(source.donorKey);
      this.setSourceStatus(source, "invalid");
      return;
    }
    if (activation.outcome === "created") this.contributions.delete(source.donorKey);

    const restricted = await this.verifyResourceIsRestricted(
      activation.run.distributionUrl
    );
    if (!restricted) {
      this.store.updateEnvironmentalRun(
        activation.run.scenarioRunId,
        {
          accessState: "missing",
          lastCheckedAt: this.now().toISOString(),
          lastErrorCode: "resource-missing",
        },
        source.donorKey
      );
      this.contributions.delete(source.donorKey);
      this.setSourceStatus(source, "unavailable");
      return;
    }

    let run = this.store.getEnvironmentalRun(
      activation.run.scenarioRunId,
      source.donorKey
    );
    if (run?.requestState === "not-requested") {
      await this.sendAccessRequest(source, marker, run);
      run = this.store.getEnvironmentalRun(run.scenarioRunId, source.donorKey);
      this.store.updateEnvironmentalRun(
        run.scenarioRunId,
        {
          accessState: "waiting",
          lastCheckedAt: this.now().toISOString(),
          lastErrorCode:
            run.requestState === "sent"
              ? ""
              : run.lastErrorCode || "request-delivery-failed",
        },
        source.donorKey
      );
      this.contributions.delete(source.donorKey);
      this.setSourceStatus(
        source,
        run.requestState === "sent" ? "waiting-for-consent" : "unavailable"
      );
      return;
    }
    if (run?.requestState !== "sent") {
      this.contributions.delete(source.donorKey);
      this.setSourceStatus(source, "unavailable");
      return;
    }

    const response = await this.authenticatedScenarioFetch(source, run);
    const checkedAt = this.now().toISOString();
    if (response.status === 403) {
      const cached = this.contributions.get(source.donorKey);
      const wasGranted = Boolean(run.lastSuccessAt) ||
        cached?.scenarioRunId === run.scenarioRunId;
      this.store.updateEnvironmentalRun(
        run.scenarioRunId,
        {
          accessState: wasGranted ? "revoked" : "waiting",
          lastCheckedAt: checkedAt,
          lastErrorCode: "",
        },
        source.donorKey
      );
      this.contributions.delete(source.donorKey);
      this.setSourceStatus(source, wasGranted ? "revoked" : "waiting-for-consent");
      return;
    }
    if (response.status === 304) {
      const cached = this.contributions.get(source.donorKey);
      if (!cached || cached.scenarioRunId !== run.scenarioRunId) {
        throw new Error("Conditional scenario response has no memory cache.");
      }
      this.store.updateEnvironmentalRun(
        run.scenarioRunId,
        {
          accessState: "ready",
          lastCheckedAt: checkedAt,
          lastSuccessAt: checkedAt,
          lastErrorCode: "",
        },
        source.donorKey
      );
      cached.dataspaceIds = [...run.dataspaceIds];
      this.setSourceStatus(source, "ready");
      return;
    }
    if (response.status === 404 || response.status === 410) {
      this.store.updateEnvironmentalRun(
        run.scenarioRunId,
        {
          accessState: "missing",
          lastCheckedAt: checkedAt,
          lastErrorCode: "resource-missing",
        },
        source.donorKey
      );
      this.contributions.delete(source.donorKey);
      this.setSourceStatus(source, "unavailable");
      return;
    }
    if (!response.ok || isRedirect(response)) throw responseError(response.status);

    const text = await readResponseTextLimited(response, this.config.maxBytes);
    const parsed = parseEnvironmentalScenarioBundle(text, {
      scenarioRunId: run.scenarioRunId,
      maxBytes: this.config.maxBytes,
    });
    const active = this.store.getActiveEnvironmentalRun(source.donorKey);
    if (!active || active.scenarioRunId !== run.scenarioRunId) return;
    if (active.sourceFingerprint && active.sourceFingerprint !== parsed.fingerprint) {
      throw new InvalidEnvironmentalScenarioError("snapshot-mutated");
    }
    const etag = response.headers.get("etag") || "";
    this.contributions.set(source.donorKey, {
      contributorKey: source.donorKey,
      scenarioRunId: run.scenarioRunId,
      etag,
      fingerprint: parsed.fingerprint,
      activities: parsed.activities,
      dataspaceIds: [...active.dataspaceIds],
    });
    this.store.updateEnvironmentalRun(
      run.scenarioRunId,
      {
        accessState: "ready",
        lastCheckedAt: checkedAt,
        lastSuccessAt: checkedAt,
        sourceEtag: etag,
        sourceFingerprint: parsed.fingerprint,
        lastErrorCode: "",
      },
      source.donorKey
    );
    this.setSourceStatus(source, "ready");
    this.lastErrorCode = "";
  }

  rebuildPublicStates() {
    const dataspaceIds = new Set([COMBINED_DATASPACE]);
    for (const source of this.sources.values()) {
      source.dataspaceIds.forEach((id) => dataspaceIds.add(id));
    }
    for (const contribution of this.contributions.values()) {
      contribution.dataspaceIds.forEach((id) => dataspaceIds.add(id));
    }
    const now = this.now();
    const states = new Map();
    for (const dataspaceId of dataspaceIds) {
      const applies = (source) =>
        !dataspaceId || source.dataspaceIds.includes(dataspaceId);
      const sources = [...this.sources.values()].filter(applies);
      const contributions = [...this.contributions.values()].filter((entry) =>
        !dataspaceId || entry.dataspaceIds.includes(dataspaceId)
      );
      const routes = limitPublicEnvironmentalRoutes(
        aggregateEnvironmentalContributions(contributions, {
          minDonorsPerRoute: this.config.minDonorsPerRoute || 3,
        })
      );
      const threshold = Math.max(1, Number(this.config.minDonorsPerRoute) || 3);
      // With an anonymity threshold, even status transitions must not reveal
      // that one or two donors already published or granted access. Until at
      // least one aggregate is visible, the public state is indistinguishable
      // from an empty scenario. Detailed donor state remains internal health data.
      let status = routes.length ? "ready" : "idle";
      if (threshold === 1 && !contributions.length && sources.length) {
        const statuses = sources.map(
          (source) => this.sourceStatuses.get(source.donorKey) || "idle"
        );
        status = statePriority.find((candidate) => statuses.includes(candidate)) || "idle";
      }
      const state = emptyPublicState(status, now);
      if (status === "ready") {
        state.routes = routes;
        state.revision = aggregateRevision(routes);
        state.geometryRevision = aggregateGeometryRevision(routes);
      }
      states.set(dataspaceId, state);
    }
    this.publicStates = states;
  }

  async sendAccessRequest(source, marker, run) {
    let inboxUrl;
    try {
      inboxUrl = await this.authManager.runWithServiceFetch(
        (solidFetch) =>
          resolveEnvironmentalOwnerInbox(
            source.ownerWebId,
            (url, options = {}) =>
              fetchWithTimeout(
                solidFetch,
                url,
                options,
                this.config.requestTimeoutMs
              )
          ),
        { retryOnAuthError: true }
      );
    } catch {
      this.store.updateEnvironmentalRun(
        run.scenarioRunId,
        { lastErrorCode: "owner-inbox-unavailable" },
        source.donorKey
      );
      return false;
    }
    const attemptedAt = this.now().toISOString();
    if (
      !this.store.claimEnvironmentalRequest(
        run.scenarioRunId,
        attemptedAt,
        source.donorKey,
        source.dataspaceIds
      )
    ) {
      return false;
    }
    const frozenRun = this.store.getEnvironmentalRun(
      run.scenarioRunId,
      source.donorKey
    );
    if (!frozenRun?.dataspaceIds?.length) {
      this.store.updateEnvironmentalRun(
        run.scenarioRunId,
        { requestState: "failed", lastErrorCode: "request-membership-missing" },
        source.donorKey
      );
      return false;
    }
    const body = buildEnvironmentalAccessRequest({
      marker,
      requestId: run.requestId,
      workerWebId: normalizeEnvironmentalResourceUrl(
        this.workerIdentity.webId,
        { allowHash: true }
      ),
      createdAt: attemptedAt,
      dataspaceIds: frozenRun.dataspaceIds,
    });
    try {
      const response = await this.authManager.runWithServiceFetch(
        async (solidFetch) => {
          const result = await fetchWithTimeout(
            solidFetch,
            inboxUrl,
            {
              method: "POST",
              headers: {
                "Content-Type": "text/turtle",
                Slug: environmentalRequestSlug(run.scenarioRunId),
              },
              body,
            },
            this.config.requestTimeoutMs
          );
          if (result.status === 401) throw responseError(401);
          return result;
        },
        { retryOnAuthError: true }
      );
      if (!response.ok || isRedirect(response)) throw responseError(response.status);
      const location = response.headers.get("location") || "";
      this.store.updateEnvironmentalRun(
        run.scenarioRunId,
        {
          requestState: "sent",
          requestSentAt: this.now().toISOString(),
          requestLocation: location ? new URL(location, inboxUrl).href : "",
          lastErrorCode: "",
        },
        source.donorKey
      );
      return true;
    } catch {
      this.store.updateEnvironmentalRun(
        run.scenarioRunId,
        { requestState: "failed", lastErrorCode: "request-delivery-failed" },
        source.donorKey
      );
      return false;
    }
  }
}
