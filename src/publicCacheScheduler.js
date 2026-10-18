import { randomUUID } from "node:crypto";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { config } from "./config.js";
import { fetchPublicDocument } from "./publicCacheFetch.js";
import { loadPublicCatalog, mapLimited } from "./publicCatalogCache.js";
import { PUBLIC_MONITORING_SOURCES } from "./publicMonitoringSources.js";
const compress = promisify(gzip);

export class PublicCacheScheduler {
  constructor({ settings = config.publicCache, registries = config.publicCache.registries,
    sources = PUBLIC_MONITORING_SOURCES, readDocument = fetchPublicDocument, now = Date.now } = {}) {
    this.settings = settings;
    this.registries = registries.slice(0, 16);
    this.sources = [...new Set(sources)];
    this.readDocument = readDocument;
    this.now = now;
    this.monitoring = new Map();
    this.catalogs = new Map();
    this.jobs = new Map();
    this.timers = new Set();
    this.controllers = new Set();
    this.started = false;
  }

  stamp(ttlMs) {
    const updatedAt = this.now();
    return { schemaVersion: 1, revision: randomUUID(), updatedAt: new Date(updatedAt).toISOString(),
      expiresAt: new Date(updatedAt + ttlMs).toISOString() };
  }

  run(name, action) {
    if (this.jobs.has(name)) return this.jobs.get(name);
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), this.settings.refreshTimeoutMs);
    const job = Promise.resolve().then(() => action(controller.signal)).finally(() => {
      clearTimeout(timer);
      this.controllers.delete(controller);
      this.jobs.delete(name);
    });
    this.jobs.set(name, job);
    return job;
  }

  refreshMonitoring() {
    return this.run("monitoring", async (signal) => {
      const next = new Map();
      let bytes = 0;
      await mapLimited(this.sources, 4, async (url) => {
        try {
          const doc = await this.readDocument(url, {
            signal, maxBytes: 32 * 1024 * 1024,
            maxDecodedBytes: url.endsWith(".json.gz") ? 128 * 1024 * 1024 : 32 * 1024 * 1024,
          });
          if (!/json/i.test(doc.contentType)) throw new Error("Expected JSON source.");
          // Preserve source text for the existing station truncation-repair parser.
          const size = Buffer.byteLength(doc.body);
          if (bytes + size > 128 * 1024 * 1024) throw new Error("Monitoring snapshot limit exceeded.");
          bytes += size;
          // Compress once while warming, not once per visitor. Keep all history
          // but avoid retaining/transferring tens of MB of repetitive JSON.
          // https://nodejs.org/docs/latest-v20.x/api/zlib.html#compressing-http-requests-and-responses
          const compressedBody = await compress(doc.body);
          next.set(url, { url: doc.url, contentType: doc.contentType, compressedBody,
            sourceBytes: size, ...this.stamp(this.settings.monitoringIntervalMs) });
        } catch {
          // Do not retain a previously public document after a failed recheck.
        }
      });
      this.monitoring = signal.aborted ? new Map() : next;
    });
  }

  refreshCatalogs() {
    return this.run("catalog", async (signal) => {
      const reads = new Map();
      let readBytes = 0;
      const sharedRead = (url, options) => {
        if (!reads.has(url)) {
          if (reads.size >= 10000 || readBytes >= 64 * 1024 * 1024) throw new Error("Public catalog refresh limit exceeded.");
          reads.set(url, Promise.resolve().then(() => this.readDocument(url, options)).then((doc) => {
            readBytes += Buffer.byteLength(doc.body);
            if (readBytes > 64 * 1024 * 1024) throw new Error("Public catalog refresh limit exceeded.");
            return doc;
          }));
        }
        return reads.get(url);
      };
      // Separate per-registry snapshots preserve each app's registry selection.
      await mapLimited(this.registries, 2, async (registry) => {
        const key = `${registry.url.replace(/\/+$/, "")}/`;
        try {
          const snapshot = await loadPublicCatalog(registry, sharedRead, { signal });
          this.catalogs.set(key, { ...snapshot, ...this.stamp(this.settings.catalogIntervalMs) });
        } catch { this.catalogs.delete(key); }
      });
    });
  }

  getMonitoring(url) {
    const doc = this.monitoring.get(url);
    return this.settings.enabled && doc && Date.parse(doc.expiresAt) > this.now() ? doc : null;
  }

  getCatalog(url) {
    const snapshot = this.catalogs.get(url);
    return this.settings.enabled && snapshot && Date.parse(snapshot.expiresAt) > this.now() ? snapshot : null;
  }

  getHealth() {
    return { enabled: this.settings.enabled, running: this.jobs.size > 0,
      monitoring: { available: this.sources.filter((url) => this.getMonitoring(url)).length, total: this.sources.length,
        refreshSeconds: this.settings.monitoringIntervalMs / 1000 },
      catalog: { available: [...this.catalogs.keys()].filter((url) => this.getCatalog(url)).length,
        total: this.registries.length, refreshSeconds: this.settings.catalogIntervalMs / 1000 } };
  }

  start() {
    if (this.started || !this.settings.enabled) return;
    this.started = true;
    const loop = async (action, interval) => {
      const startedAt = this.now();
      try { await action(); } catch { /* Availability is reported through health. */ }
      if (!this.started) return;
      const timer = setTimeout(() => { this.timers.delete(timer); void loop(action, interval); }, Math.max(1000, interval / 2 - (this.now() - startedAt)));
      this.timers.add(timer);
    };
    void loop(() => this.refreshMonitoring(), this.settings.monitoringIntervalMs);
    void loop(() => this.refreshCatalogs(), this.settings.catalogIntervalMs);
  }

  stop() {
    this.started = false;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const controller of this.controllers) controller.abort();
    this.monitoring.clear();
    this.catalogs.clear();
  }
}
