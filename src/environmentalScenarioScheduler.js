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
const ENVIRONMENTAL_DISCOVERY_MAX_RDF_BYTES = 2_097_152;
const ENVIRONMENTAL_DISCOVERY_DEFAULTS = Object.freeze({
  maxRegistriesPerPoll: 8,
  maxRegistryEntriesPerPoll: 64,
  maxRegistryMembersPerPoll: 32,
  discoveryTimeoutMs: 25_000,
});
const ENVIRONMENTAL_DISCOVERY_HARD_LIMITS = Object.freeze({
  maxRegistriesPerPoll: 32,
  maxRegistryEntriesPerPoll: 512,
  maxRegistryMembersPerPoll: 256,
  discoveryTimeoutMs: 60_000,
});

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

const discoveryError = (code) => {
  const error = new Error("Environmental registry discovery failed.");
  error.code = code;
  return error;
};

const readDiscoveryBodyLimited = async (response, signal, maxBytes) => {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let rejectOnAbort;
  const aborted = new Promise((_, reject) => {
    rejectOnAbort = () => reject(discoveryError("registry-discovery-timeout"));
    signal.addEventListener("abort", rejectOnAbort, { once: true });
  });
  try {
    if (signal.aborted) throw discoveryError("registry-discovery-timeout");
    while (true) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += bytes.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw discoveryError("registry-discovery-response-too-large");
      }
      chunks.push(Buffer.from(bytes));
    }
    return Buffer.concat(chunks, total);
  } finally {
    signal.removeEventListener("abort", rejectOnAbort);
    try {
      reader.releaseLock();
    } catch {
      // The stream may already be errored or cancelled.
    }
  }
};

// Buffering is intentional for the small public RDF discovery documents. It
// keeps the abort deadline active until the body has actually been consumed and
// gives the Inrupt parser a hard byte bound rather than only limiting references
// after an arbitrarily large container was already parsed.
const fetchDiscoveryResponse = async (
  fetch,
  input,
  options,
  timeoutMs,
  maxBytes = ENVIRONMENTAL_DISCOVERY_MAX_RDF_BYTES
) => {
  const controller = new AbortController();
  const callerSignal = options?.signal;
  const abortFromCaller = () => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) abortFromCaller();
  else callerSignal?.addEventListener("abort", abortFromCaller, { once: true });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(input, {
      ...options,
      redirect: "manual",
      signal: controller.signal,
    });
    const bytes = await readDiscoveryBodyLimited(
      response,
      controller.signal,
      maxBytes
    );
    const headers = new Headers(response.headers);
    headers.delete("content-encoding");
    headers.delete("content-length");
    headers.delete("transfer-encoding");
    const bodyForbidden = [101, 204, 205, 304].includes(response.status);
    const buffered = new Response(bodyForbidden ? null : bytes, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
    const inputUrl =
      typeof input === "string" || input instanceof URL
        ? String(input)
        : String(input?.url || "");
    Object.defineProperty(buffered, "url", {
      configurable: true,
      value: response.url || inputUrl.split("#", 1)[0],
    });
    return buffered;
  } catch (error) {
    if (controller.signal.aborted && !callerSignal?.aborted) {
      throw discoveryError("registry-discovery-timeout");
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    callerSignal?.removeEventListener("abort", abortFromCaller);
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

const boundedDiscoveryInteger = (value, fallback, hardMaximum) => {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, hardMaximum);
};

const environmentalDiscoveryBounds = (scenarioConfig = {}) => ({
  maxRegistriesPerPoll: boundedDiscoveryInteger(
    scenarioConfig.maxRegistriesPerPoll,
    ENVIRONMENTAL_DISCOVERY_DEFAULTS.maxRegistriesPerPoll,
    ENVIRONMENTAL_DISCOVERY_HARD_LIMITS.maxRegistriesPerPoll
  ),
  maxRegistryEntriesPerPoll: boundedDiscoveryInteger(
    scenarioConfig.maxRegistryEntriesPerPoll,
    ENVIRONMENTAL_DISCOVERY_DEFAULTS.maxRegistryEntriesPerPoll,
    ENVIRONMENTAL_DISCOVERY_HARD_LIMITS.maxRegistryEntriesPerPoll
  ),
  maxRegistryMembersPerPoll: boundedDiscoveryInteger(
    scenarioConfig.maxRegistryMembersPerPoll,
    ENVIRONMENTAL_DISCOVERY_DEFAULTS.maxRegistryMembersPerPoll,
    ENVIRONMENTAL_DISCOVERY_HARD_LIMITS.maxRegistryMembersPerPoll
  ),
  discoveryTimeoutMs: boundedDiscoveryInteger(
    scenarioConfig.discoveryTimeoutMs,
    ENVIRONMENTAL_DISCOVERY_DEFAULTS.discoveryTimeoutMs,
    ENVIRONMENTAL_DISCOVERY_HARD_LIMITS.discoveryTimeoutMs
  ),
});

const mergeDiscoverySource = (target, source) => {
  const prior = target.get(source.donorKey);
  target.set(
    source.donorKey,
    prior
      ? {
          ...source,
          dataspaceIds: [
            ...new Set([...prior.dataspaceIds, ...source.dataspaceIds]),
          ].sort(),
        }
      : source
  );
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
    this.discoverySweep = null;
    this.sources = new Map();
    this.contributions = new Map();
    this.sourceStatuses = new Map();
    this.publicStates = new Map([
      [COMBINED_DATASPACE, emptyPublicState("idle", this.now())],
    ]);
    this.lastErrorCode = "";
    this.sharedPublicState = emptyPublicState("idle", this.now());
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

  hasPublicDataspaceId(dataspaceId) {
    const requested = String(dataspaceId || "").trim();
    if (!requested || !isValidStatisticsEventSourceId(requested)) return false;
    if (this.hasRegistryDiscovery()) {
      return this.config.registries.some(
        (registry) => String(registry?.id || "").trim() === requested
      );
    }
    return requested === "legacy";
  }

  getSharedPublicState() {
    return structuredClone(this.sharedPublicState);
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
    this.sharedPublicState = emptyPublicState(status, this.now());
    const dataspaceIds = new Set([
      COMBINED_DATASPACE,
      ...[...this.publicStates.keys()].filter(
        (id) => !this.hasRegistryDiscovery() || id !== "legacy"
      ),
    ]);
    for (const source of this.sources.values()) {
      source.dataspaceIds.forEach((id) => dataspaceIds.add(id));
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

  allowsLegacyRekey(source) {
    if (!this.hasRegistryDiscovery()) return false;
    const formerOwnerWebId = normalizeEnvironmentalResourceUrl(
      this.config?.ownerWebId,
      { allowHash: true }
    );
    const discoveredOwnerWebId = normalizeEnvironmentalResourceUrl(
      source?.ownerWebId,
      { allowHash: true }
    );
    return Boolean(
      formerOwnerWebId &&
        discoveredOwnerWebId === formerOwnerWebId &&
        source?.donorKey === donorKeyForWebId(formerOwnerWebId)
    );
  }

  discoverySweepSignature() {
    return createHash("sha256")
      .update(
        JSON.stringify(
          this.config.registries.map(({ id, url }) => ({ id, url }))
        )
      )
      .digest("hex");
  }

  currentDiscoverySweep() {
    const signature = this.discoverySweepSignature();
    if (this.discoverySweep?.signature === signature) return this.discoverySweep;
    this.discoverySweep = {
      signature,
      nextRegistryIndex: 0,
      failed: false,
      sources: new Map(),
      registries: this.config.registries.map((registry) => ({
        registry,
        entryOffset: 0,
        revision: "",
        complete: false,
      })),
    };
    return this.discoverySweep;
  }

  selectDiscoveryRegistries(sweep, maximum) {
    const selected = [];
    const total = sweep.registries.length;
    let inspected = 0;
    while (inspected < total && selected.length < maximum) {
      const index = (sweep.nextRegistryIndex + inspected) % total;
      if (!sweep.registries[index].complete) selected.push(index);
      inspected += 1;
    }
    if (selected.length) {
      sweep.nextRegistryIndex = (selected[selected.length - 1] + 1) % total;
    }
    return selected;
  }

  async discoverSources() {
    if (!this.hasRegistryDiscovery()) {
      return { sources: new Map([["legacy", this.legacySource()]]), complete: true };
    }
    const bounds = environmentalDiscoveryBounds(this.config);
    const sweep = this.currentDiscoverySweep();
    const entryBudget = Math.min(
      bounds.maxRegistryEntriesPerPoll,
      bounds.maxRegistryMembersPerPoll
    );
    const selectedIndexes = this.selectDiscoveryRegistries(
      sweep,
      Math.min(bounds.maxRegistriesPerPoll, entryBudget)
    );
    if (!selectedIndexes.length) {
      const complete = !sweep.failed;
      const sources = new Map(sweep.sources);
      this.discoverySweep = null;
      return { sources, complete };
    }
    const baseEntryQuota = Math.floor(entryBudget / selectedIndexes.length);
    const extraEntryQuotas = entryBudget % selectedIndexes.length;
    const discoveryDeadline = Date.now() + bounds.discoveryTimeoutMs;
    // Dataspace registries, their member documents, and WebID profiles are
    // deliberately public discovery resources. Reading them through the
    // long-lived service session made discovery depend on an OIDC access token:
    // per-registry/profile error isolation swallowed an expired-token response,
    // so runWithServiceFetch could not refresh the session and donors could be
    // skipped indefinitely. Keep authenticated fetches for the restricted
    // donation and Inbox operations, but discover public identities through
    // unauthenticated requests to public registry and WebID resources.
    const timedFetch = (input, options = {}) => {
      const remainingMs = discoveryDeadline - Date.now();
      if (remainingMs <= 0) {
        throw discoveryError("registry-discovery-timeout");
      }
      const configuredRequestMs = Number(this.config.requestTimeoutMs);
      const requestMs =
        Number.isFinite(configuredRequestMs) && configuredRequestMs > 0
          ? configuredRequestMs
          : remainingMs;
      return fetchDiscoveryResponse(
        this.publicFetch,
        input,
        options,
        Math.min(requestMs, remainingMs)
      );
    };
    const registryResults = await mapWithBoundedConcurrency(
      selectedIndexes,
      REGISTRY_DISCOVERY_CONCURRENCY,
      async (stateIndex, selectedIndex) => {
        const state = sweep.registries[stateIndex];
        let entryError = false;
        const maxEntries =
          baseEntryQuota + (selectedIndex < extraEntryQuotas ? 1 : 0);
        try {
          const page = await listRegistryMembers(
            state.registry.url,
            timedFetch,
            {
              concurrency: REGISTRY_ENTRY_CONCURRENCY,
              entryOffset: state.entryOffset,
              includePage: true,
              maxEntries,
              maxMembers: maxEntries,
              onEntryError: () => {
                entryError = true;
              },
            }
          );
          return { state, page, entryError };
        } catch {
          sweep.failed = true;
          return { state, page: null, entryError: true };
        }
      }
    );

    let revisionChanged = false;
    const memberDataspaces = new Map();
    for (const { state, page, entryError } of registryResults) {
      if (!page) continue;
      if (state.revision && state.revision !== page.revision) {
        revisionChanged = true;
        continue;
      }
      state.revision = page.revision;
      state.entryOffset = page.nextEntryOffset;
      state.complete = page.complete;
      if (entryError) sweep.failed = true;
      for (const ownerWebId of page.members) {
        const ids = memberDataspaces.get(ownerWebId) || new Set();
        ids.add(state.registry.id);
        memberDataspaces.set(ownerWebId, ids);
      }
    }
    if (revisionChanged) {
      // Offset pagination is only reconciled against one stable registry
      // snapshot. A changed container starts a fresh sweep and cannot cause an
      // existing donor to be archived from a shifted page.
      this.discoverySweep = null;
      return { sources: new Map(), complete: false };
    }

    const pollSources = new Map();
    const profiles = await mapWithBoundedConcurrency(
      memberDataspaces.entries(),
      PROFILE_DISCOVERY_CONCURRENCY,
      async ([ownerWebId, dataspaceIds]) => {
        try {
          const resources = await discoverMemberResources(ownerWebId, timedFetch);
          return { ownerWebId, dataspaceIds: [...dataspaceIds], resources };
        } catch {
          sweep.failed = true;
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
      if (!source) {
        sweep.failed = true;
        continue;
      }
      mergeDiscoverySource(pollSources, source);
      mergeDiscoverySource(sweep.sources, source);
    }

    const sweepFinished = sweep.registries.every((state) => state.complete);
    if (!sweepFinished) return { sources: pollSources, complete: false };
    const complete = !sweep.failed && Date.now() < discoveryDeadline;
    const sources = new Map(sweep.sources);
    this.discoverySweep = null;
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
      // A completed poll owns the current health result. Expected absent public
      // markers must be able to clear an error left by a previous poll.
      this.lastErrorCode = "";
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
    if (response.status === 401 || response.status === 403) {
      try {
        await response.body?.cancel();
      } catch {
        // Best effort only.
      }
      return { missing: false, unavailable: true, marker: null };
    }
    if (response.status === 404 || response.status === 410) {
      try {
        await response.body?.cancel();
      } catch {
        // Best effort only.
      }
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
    if (markerResult.unavailable) {
      const active = this.store.getActiveEnvironmentalRun(source.donorKey);
      const guardedLegacyDonor = !active && this.allowsLegacyRekey(source);
      const legacyActive = guardedLegacyDonor
        ? this.store.getActiveEnvironmentalRun("legacy")
        : null;
      const historyRun = active || legacyActive;
      const historyDonorKey = active ? source.donorKey : "legacy";
      const hadValidContribution =
        this.contributions.has(source.donorKey) ||
        (guardedLegacyDonor && this.contributions.has("legacy"));
      this.contributions.delete(source.donorKey);
      if (guardedLegacyDonor) this.contributions.delete("legacy");
      if (!historyRun && !hadValidContribution) {
        // Registry membership does not imply that a Pod publishes City Tours.
        // A protected/non-public marker is therefore an expected empty signal
        // until this donor has an active or previously valid run.
        this.setSourceStatus(source, "idle");
        return;
      }
      if (historyRun) {
        this.store.updateEnvironmentalRun(
          historyRun.scenarioRunId,
          {
            accessState: "unavailable",
            lastCheckedAt: this.now().toISOString(),
            lastErrorCode: "marker-unavailable",
          },
          historyDonorKey
        );
      }
      this.setSourceStatus(source, "unavailable");
      const error = new Error("Environmental scenario marker is unavailable.");
      error.code = "marker-unavailable";
      throw error;
    }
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
      allowLegacyRekey: this.allowsLegacyRekey(source),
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
      cached.publicationScope = run.publicationScope;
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
    const legacyUpgrade = active.donationMode === "snapshot" &&
      (this.config.legacyContinuousWebIds || []).includes(source.ownerWebId) &&
      marker.donationMode === "continuous" && parsed.donationMode === "continuous";
    const donationMode = legacyUpgrade ? "continuous" : (active.donationMode || "snapshot");
    if (parsed.donationMode !== donationMode || (marker.donationMode || "snapshot") !== donationMode) {
      throw new InvalidEnvironmentalScenarioError("donation-mode-mismatch");
    }
    if (donationMode !== "continuous" && active.sourceFingerprint && active.sourceFingerprint !== parsed.fingerprint) {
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
      publicationScope: active.publicationScope,
    });
    this.store.updateEnvironmentalRun(
      run.scenarioRunId,
      {
        accessState: "ready",
        lastCheckedAt: checkedAt,
        lastSuccessAt: checkedAt,
        sourceEtag: etag,
        sourceFingerprint: parsed.fingerprint,
        donationMode,
        lastErrorCode: "",
      },
      source.donorKey
    );
    this.setSourceStatus(source, "ready");
  }

  rebuildPublicStates() {
    const dataspaceIds = new Set([COMBINED_DATASPACE]);
    for (const source of this.sources.values()) {
      source.dataspaceIds.forEach((id) => dataspaceIds.add(id));
    }
    // Public partitions follow current registry discovery. A migrated legacy
    // contribution intentionally retains its frozen ["legacy"] consent scope;
    // in registry mode it may feed only the combined state, never a newly
    // discovered dataspace partition.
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
          minDonorsPerRoute: this.config.minDonorsPerRoute || 1,
        })
      );
      // A partition becomes ready as soon as its configured contributor minimum
      // is met. With the default minimum of one, this reveals that at least one
      // approved contribution exists in that Dataspace partition. Direct donor
      // identity, Pod locations, request state, and access errors stay internal.
      const status = routes.length ? "ready" : "idle";
      const state = emptyPublicState(status, now);
      if (status === "ready") {
        state.routes = routes;
        state.revision = aggregateRevision(routes);
        state.geometryRevision = aggregateGeometryRevision(routes);
      }
      states.set(dataspaceId, state);
    }
    this.publicStates = states;
    // The internal combined state includes old, scoped grants and is NOT public.
    // Only contributions fetched after a new shared request was approved qualify.
    // One entry per donor/current run prevents double counting across registries.
    const sharedRoutes = limitPublicEnvironmentalRoutes(
      aggregateEnvironmentalContributions(
        [...this.contributions.values()].filter((entry) => entry.publicationScope === "shared"),
        { minDonorsPerRoute: this.config.minDonorsPerRoute || 1 }
      )
    );
    this.sharedPublicState = emptyPublicState(sharedRoutes.length ? "ready" : "idle", now);
    if (sharedRoutes.length) {
      this.sharedPublicState.routes = sharedRoutes;
      this.sharedPublicState.revision = aggregateRevision(sharedRoutes);
      this.sharedPublicState.geometryRevision = aggregateGeometryRevision(sharedRoutes);
    }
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
        source.dataspaceIds,
        "shared",
        marker.donationMode || "snapshot"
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
      publicationScope: frozenRun.publicationScope,
      donationMode: frozenRun.donationMode,
      minDonorsPerRoute: this.config.minDonorsPerRoute || 1,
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
