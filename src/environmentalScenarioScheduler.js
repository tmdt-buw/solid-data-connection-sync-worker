import { randomUUID } from "node:crypto";
import { config } from "./config.js";
import {
  InvalidEnvironmentalScenarioError,
  parseEnvironmentalScenarioBundle,
  scenarioRevision,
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

const emptyPublicState = (status = "idle", now = new Date()) => ({
  schemaVersion: 1,
  revision: null,
  status,
  updatedAt: now.toISOString(),
  activities: null,
  track: null,
  activitySummary: null,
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
    this.cache = null;
    this.publicState = emptyPublicState("idle", this.now());
    this.lastErrorCode = "";
  }

  validateConfiguration() {
    const fail = () => {
      throw new EnvironmentalConfigurationError(
        "Environmental scenario configuration is incomplete."
      );
    };
    if (!this.store || typeof this.store.activateEnvironmentalRun !== "function") fail();
    if (
      !this.authManager ||
      typeof this.authManager.runWithServiceFetch !== "function"
    ) {
      fail();
    }
    const markerUrl = normalizeEnvironmentalResourceUrl(this.config?.markerUrl);
    const dataUrlPrefix = normalizeEnvironmentalContainerUrl(
      this.config?.dataUrlPrefix
    );
    const ownerWebId = normalizeEnvironmentalResourceUrl(
      this.config?.ownerWebId,
      { allowHash: true }
    );
    const workerWebId = normalizeEnvironmentalResourceUrl(
      this.workerIdentity?.webId,
      { allowHash: true }
    );
    if (
      !markerUrl ||
      !dataUrlPrefix ||
      !ownerWebId ||
      !workerWebId ||
      !this.workerIdentity?.oidcIssuer ||
      !this.workerIdentity?.clientId ||
      !this.workerIdentity?.clientSecret ||
      typeof this.publicFetch !== "function"
    ) {
      fail();
    }
    const ownerOrigin = new URL(ownerWebId).origin;
    if (
      new URL(markerUrl).origin !== ownerOrigin ||
      new URL(dataUrlPrefix).origin !== ownerOrigin
    ) {
      fail();
    }
  }

  getPublicState() {
    return structuredClone(this.publicState);
  }

  getHealth() {
    return {
      enabled: Boolean(this.config?.enabled),
      running: this.running,
      status: this.publicState.status,
      lastErrorCode: this.lastErrorCode || null,
    };
  }

  setUnavailable(status, errorCode) {
    this.publicState = emptyPublicState(status, this.now());
    this.lastErrorCode = errorCode || "";
  }

  publishCache() {
    if (!this.cache) {
      this.setUnavailable("unavailable", "missing-memory-cache");
      return;
    }
    this.publicState = {
      schemaVersion: 1,
      revision: this.cache.revision,
      status: "ready",
      updatedAt: this.now().toISOString(),
      activities: this.cache.activities,
      // Deprecated compatibility aliases for the original single-activity API.
      track: this.cache.track,
      activitySummary: this.cache.activitySummary,
    };
    this.lastErrorCode = "";
  }

  clearCache(status, errorCode) {
    this.cache = null;
    this.setUnavailable(status, errorCode);
  }

  start() {
    if (!this.config?.enabled || this.timer) return;
    try {
      this.validateConfiguration();
    } catch {
      this.setUnavailable("unavailable", "misconfigured");
      return;
    }

    const intervalMs = this.config.pollSeconds * 1000;
    this.timer = setInterval(() => {
      this.run().catch(() => {
        console.error("Environmental scenario refresh failed.");
      });
    }, intervalMs);
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      this.run().catch(() => {
        console.error("Initial environmental scenario refresh failed.");
      });
    }, 3000);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.initialTimer) clearTimeout(this.initialTimer);
    this.timer = null;
    this.initialTimer = null;
  }

  async run() {
    if (!this.config?.enabled || this.running) return this.getPublicState();
    this.running = true;
    try {
      this.validateConfiguration();
      const markerResult = await this.loadMarker();
      if (markerResult.missing) {
        this.store.archiveActiveEnvironmentalRun("marker-missing");
        this.clearCache("idle", "");
        return this.getPublicState();
      }

      const marker = markerResult.marker;
      if (marker.status === "reset") {
        this.store.archiveActiveEnvironmentalRun("marker-reset");
        this.clearCache("idle", "");
        return this.getPublicState();
      }

      const activation = this.store.activateEnvironmentalRun({
        ...marker,
        requestId: randomUUID(),
      });
      if (activation.outcome === "replay") {
        this.clearCache("invalid", "replayed-run-id");
        return this.getPublicState();
      }
      if (activation.outcome === "created") {
        this.cache = null;
      }

      await this.processActiveRun(marker, activation.run);
      return this.getPublicState();
    } catch (error) {
      const invalid =
        error instanceof InvalidEnvironmentalMarkerError ||
        error instanceof InvalidEnvironmentalScenarioError;
      this.setUnavailable(invalid ? "invalid" : "unavailable", error?.code || "refresh-failed");
      return this.getPublicState();
    } finally {
      this.running = false;
    }
  }

  async loadMarker() {
    const response = await fetchWithTimeout(
      this.publicFetch,
      this.config.markerUrl,
      {
        method: "GET",
        cache: "no-store",
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache",
        },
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
        dataUrlPrefix: this.config.dataUrlPrefix,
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
      // The response status is sufficient; cancellation is best effort.
    }
    if (response.status === 401 || response.status === 403) return true;
    if (response.status === 404 || response.status === 410) return false;
    if (response.ok || isRedirect(response)) {
      const error = new InvalidEnvironmentalScenarioError(
        response.ok ? "resource-is-public" : "resource-redirected"
      );
      throw error;
    }
    throw responseError(response.status);
  }

  async authenticatedScenarioFetch(run) {
    return this.authManager.runWithServiceFetch(
      async (solidFetch) => {
        const headers = {
          Accept: "application/geo+json, application/json",
          "Cache-Control": "no-cache",
        };
        if (this.cache?.scenarioRunId === run.scenarioRunId && this.cache.etag) {
          headers["If-None-Match"] = this.cache.etag;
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

  async processActiveRun(marker, originalRun) {
    const restricted = await this.verifyResourceIsRestricted(
      originalRun.distributionUrl
    );
    if (!restricted) {
      this.store.updateEnvironmentalRun(originalRun.scenarioRunId, {
        accessState: "missing",
        lastCheckedAt: this.now().toISOString(),
        lastErrorCode: "resource-missing",
      });
      this.clearCache("unavailable", "resource-missing");
      return;
    }

    const requestRun = this.store.getEnvironmentalRun(originalRun.scenarioRunId);
    if (requestRun?.requestState === "not-requested") {
      await this.sendAccessRequest(marker, requestRun);
      const afterRequest = this.store.getEnvironmentalRun(originalRun.scenarioRunId);
      this.store.updateEnvironmentalRun(originalRun.scenarioRunId, {
        accessState: "waiting",
        lastCheckedAt: this.now().toISOString(),
        lastErrorCode:
          afterRequest?.requestState === "sent"
            ? ""
            : afterRequest?.lastErrorCode || "request-delivery-failed",
      });
      if (afterRequest?.requestState === "sent") {
        this.clearCache("waiting-for-consent", "");
      } else {
        this.clearCache("unavailable", "request-delivery-failed");
      }
      return;
    }
    if (requestRun?.requestState !== "sent") {
      this.clearCache("unavailable", "request-delivery-failed");
      return;
    }

    const response = await this.authenticatedScenarioFetch(originalRun);
    const checkedAt = this.now().toISOString();
    if (response.status === 403) {
      const current = this.store.getEnvironmentalRun(originalRun.scenarioRunId);
      const wasGranted = Boolean(current?.lastSuccessAt) ||
        this.cache?.scenarioRunId === originalRun.scenarioRunId;
      const afterRequest = this.store.getEnvironmentalRun(originalRun.scenarioRunId);
      this.store.updateEnvironmentalRun(originalRun.scenarioRunId, {
        accessState: wasGranted ? "revoked" : "waiting",
        lastCheckedAt: checkedAt,
        lastErrorCode:
          afterRequest?.requestState === "sent"
            ? ""
            : afterRequest?.lastErrorCode || "request-delivery-failed",
      });
      if (wasGranted) {
        this.clearCache("revoked", "");
      } else if (afterRequest?.requestState === "sent") {
        this.clearCache("waiting-for-consent", "");
      } else {
        this.clearCache("unavailable", "request-delivery-failed");
      }
      return;
    }

    if (response.status === 304) {
      if (this.cache?.scenarioRunId !== originalRun.scenarioRunId) {
        throw new Error("Conditional scenario response has no memory cache.");
      }
      this.store.updateEnvironmentalRun(originalRun.scenarioRunId, {
        accessState: "ready",
        lastCheckedAt: checkedAt,
        lastSuccessAt: checkedAt,
        lastErrorCode: "",
      });
      this.publishCache();
      return;
    }
    if (response.status === 404 || response.status === 410) {
      this.store.updateEnvironmentalRun(originalRun.scenarioRunId, {
        accessState: "missing",
        lastCheckedAt: checkedAt,
        lastErrorCode: "resource-missing",
      });
      this.clearCache("unavailable", "resource-missing");
      return;
    }
    if (!response.ok || isRedirect(response)) throw responseError(response.status);

    const text = await readResponseTextLimited(response, this.config.maxBytes);
    const parsed = parseEnvironmentalScenarioBundle(text, {
      scenarioRunId: originalRun.scenarioRunId,
      maxBytes: this.config.maxBytes,
    });
    const active = this.store.getActiveEnvironmentalRun();
    if (!active || active.scenarioRunId !== originalRun.scenarioRunId) return;
    if (active.sourceFingerprint && active.sourceFingerprint !== parsed.fingerprint) {
      throw new InvalidEnvironmentalScenarioError("snapshot-mutated");
    }

    const etag = response.headers.get("etag") || "";
    this.cache = {
      scenarioRunId: originalRun.scenarioRunId,
      etag,
      revision: scenarioRevision(originalRun.scenarioRunId, parsed.fingerprint),
      activities: parsed.activities,
      track: parsed.track,
      activitySummary: parsed.activitySummary,
    };
    this.store.updateEnvironmentalRun(originalRun.scenarioRunId, {
      accessState: "ready",
      lastCheckedAt: checkedAt,
      lastSuccessAt: checkedAt,
      sourceEtag: etag,
      sourceFingerprint: parsed.fingerprint,
      lastErrorCode: "",
    });
    this.publishCache();
  }

  async sendAccessRequest(marker, run) {
    let inboxUrl;
    try {
      inboxUrl = await this.authManager.runWithServiceFetch(
        (solidFetch) =>
          resolveEnvironmentalOwnerInbox(
            this.config.ownerWebId,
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
      this.store.updateEnvironmentalRun(run.scenarioRunId, {
        lastErrorCode: "owner-inbox-unavailable",
      });
      return false;
    }

    const attemptedAt = this.now().toISOString();
    if (!this.store.claimEnvironmentalRequest(run.scenarioRunId, attemptedAt)) {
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
      this.store.updateEnvironmentalRun(run.scenarioRunId, {
        requestState: "sent",
        requestSentAt: this.now().toISOString(),
        requestLocation: location ? new URL(location, inboxUrl).href : "",
        lastErrorCode: "",
      });
      return true;
    } catch {
      this.store.updateEnvironmentalRun(run.scenarioRunId, {
        requestState: "failed",
        lastErrorCode: "request-delivery-failed",
      });
      return false;
    }
  }
}
