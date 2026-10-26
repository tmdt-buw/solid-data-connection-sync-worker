import { readPublicCatalogDocument } from './publicCatalogRead.js';
import {discoverEnvironmentalSources, resolveEnvironmentalSource, readEnvironmentalSource} from './environmentalSources.js';
import { environmentalCatalogSources } from './environmentalCatalog.js';
import { randomUUID } from "node:crypto";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { config } from "./config.js";
import { fetchPublicDocument } from "./publicCacheFetch.js";
import { loadPublicCatalog, mapLimited } from "./publicCatalogCache.js";
import { PUBLIC_MONITORING_SOURCES, isImportHistorySource } from "./publicMonitoringSources.js";
const compress = promisify(gzip);

export class PublicCacheScheduler {
  constructor({ settings = config.publicCache, registries = config.publicCache.registries,
    sources = PUBLIC_MONITORING_SOURCES, readDocument = fetchPublicDocument, now = Date.now,
    maxEnvironmentalCompressedBytes = 256 * 1024 * 1024 } = {}) {
    if (!Number.isSafeInteger(maxEnvironmentalCompressedBytes) || maxEnvironmentalCompressedBytes <= 0 || maxEnvironmentalCompressedBytes > 256 * 1024 * 1024) {
      throw new Error('Invalid environmental cache capacity.');
    }
    this.maxEnvironmentalCompressedBytes = maxEnvironmentalCompressedBytes;
    this.settings = settings;
    this.registries = registries.slice(0, 16);
    this.sources = [...new Set(sources)];
    this.readDocument = readDocument;
    this.now = now;
    this.monitoring = new Map();
    this.catalogs = new Map();
    this.environmental = new Map();
    this.environmentalSources = new Map();
    this.environmentalReads = new Map();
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
          const readOptions = {
            signal, maxBytes: 32 * 1024 * 1024,
            maxDecodedBytes: url.endsWith(".json.gz") || isImportHistorySource(url) ? 128 * 1024 * 1024 : 32 * 1024 * 1024,
          };
          let doc;
          if (isImportHistorySource(url)) {
            try { doc = await this.readDocument(url + '.gz', readOptions); }
            catch (error) { if (error.status !== 404) throw error; }
          }
          doc ||= await this.readDocument(url, readOptions);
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
          reads.set(url, Promise.resolve().then(() => readPublicCatalogDocument(this.readDocument, url, options)).then((doc) => {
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
          const sources = environmentalCatalogSources(snapshot), documents = new Map();
          let sourceBytes = 0;
          await mapLimited(sources, 2, async (source) => {
            try {
              const doc = await this.readDocument(source.sourceUrl, { signal, maxBytes: 16 * 1024 * 1024, maxDecodedBytes: 64 * 1024 * 1024 });
              const rows = JSON.parse(doc.body);
              if (!Array.isArray(rows) || rows.length > 200000) throw Error('Invalid environmental history.');
              sourceBytes += Buffer.byteLength(doc.body);
              if (sourceBytes > 128 * 1024 * 1024) throw Error('Environmental snapshot exceeds limit.');
              documents.set(source.sourceUrl, { ...source, compressedBody: await compress(doc.body) });
            } catch { /* Do not retain a public resource after access is revoked. */ }
          });
          if (signal.aborted) this.environmental.delete(key);
          else this.environmental.set(key, { sources, documents, ...this.stamp(this.settings.catalogIntervalMs) });
          await this.refreshEnvironmentalSources(key, snapshot, signal);
        } catch { this.catalogs.delete(key); this.environmental.delete(key); this.environmentalSources.delete(key); }
      });
    });
  }

  async refreshEnvironmentalSources(key, catalog, signal) {
    const sources=discoverEnvironmentalSources(catalog), documents=new Map(); let bytes=0;
    const resolved=[];
    await mapLimited(sources,3,async source=>{
      try { resolved.push(await resolveEnvironmentalSource(source,this.readDocument,signal)); }
      catch { resolved.push({...source,files:[{url:source.sourceUrl,time:null}],error:'archive-unavailable'}); }
    });
    await mapLimited(resolved,3,async source=>{
      if(source.error)return;
      try {
        const doc=await readEnvironmentalSource(source.sourceUrl,source,this.readDocument,signal);
        const size=Buffer.byteLength(doc.body),compressedBody=await compress(doc.body);
        // Only the compressed buffer is retained. Decoded histories remain
        // bounded per document by readEnvironmentalSource. Reserve capacity
        // after compression with no await between the check and insertion.
        const nextBytes=bytes-(documents.get(source.sourceUrl)?.compressedBody.length||0)+compressedBody.length;
        if(nextBytes>this.maxEnvironmentalCompressedBytes)throw Error('Source cache capacity exceeded.');
        bytes=nextBytes;
        source.downloadUrl=doc.url;source.bytes=size;
        documents.set(source.sourceUrl,{compressedBody,contentType:doc.contentType,downloadUrl:doc.url});
      } catch { source.error='unavailable'; }
    });
    if(signal.aborted)this.environmentalSources.delete(key);
    else this.environmentalSources.set(key,{sources:resolved,documents,...this.stamp(this.settings.catalogIntervalMs)});
  }

  getEnvironmentalSources(registry) {
    const value=this.environmentalSources.get(registry);
    return this.settings.enabled&&value&&Date.parse(value.expiresAt)>this.now()?value:null;
  }

  async getEnvironmentalFile(registry,url) {
    let snapshot=this.getEnvironmentalSources(registry);if(!snapshot)return null;
    const source=snapshot.sources.find(s=>s.files.some(f=>f.url===url));if(!source)return null;
    if(snapshot.documents.has(url))return snapshot.documents.get(url);
    const key=registry+'\n'+url;
    if(this.environmentalReads.has(key))return this.environmentalReads.get(key);
    if(this.environmentalReads.size>=8)throw Error('History requests busy.');
    const request=(async()=>{
      const signal=AbortSignal.timeout(45000);
      for(let attempt=0;attempt<3;attempt++){
        // A refresh is not a revocation. Recheck membership and public access in
        // the new snapshot instead of returning a false 404 or serving old data.
        const currentSource=snapshot.sources.find(s=>s.files.some(f=>f.url===url));
        if(!currentSource)return null;
        if(snapshot.documents.has(url))return snapshot.documents.get(url);
        const doc=await readEnvironmentalSource(url,currentSource,this.readDocument,signal);
        const value={compressedBody:await compress(doc.body),contentType:doc.contentType,downloadUrl:doc.url};
        const current=this.getEnvironmentalSources(registry);
        if(!current)return null;
        if(current!==snapshot){snapshot=current;continue;}
        const used=[...snapshot.documents.values()].reduce((n,d)=>n+d.compressedBody.length,0);
        if(snapshot.documents.size<512&&used+value.compressedBody.length<=64*1024*1024)snapshot.documents.set(url,value);
        return value;
      }
      throw Error('Catalog changed repeatedly while loading history.');
    })().finally(()=>this.environmentalReads.delete(key));
    this.environmentalReads.set(key,request);return request;
  }

  getMonitoring(url) {
    const doc = this.monitoring.get(this.monitoringSource(url));
    return this.settings.enabled && doc && Date.parse(doc.expiresAt) > this.now() ? doc : null;
  }

  monitoringSource(url) {
    if (this.sources.includes(url)) return url;
    const legacy = typeof url === 'string' && url.endsWith('.gz') ? url.slice(0, -3) : '';
    return isImportHistorySource(legacy) && this.sources.includes(legacy) ? legacy : null;
  }

  getCatalog(url) {
    const snapshot = this.catalogs.get(url);
    return this.settings.enabled && snapshot && Date.parse(snapshot.expiresAt) > this.now() ? snapshot : null;
  }

  getEnvironmental(registry) {
    const value = this.environmental.get(registry);
    return this.settings.enabled && value && Date.parse(value.expiresAt) > this.now() ? value : null;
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
    this.environmental.clear();
    this.environmentalSources.clear();
  }
}
