import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { config } from "./config.js";
import { StatisticsScheduler } from "./statisticsScheduler.js";
import { ensureStatisticsContainers, reconcileStatisticsAcl } from "./statisticsPod.js";
import { isStatisticsUrlWithinBase, normalizeSafeStatisticsContainerUrl } from "./statisticsUrlSafety.js";

export const statisticsFingerprint = plans => createHash("sha256").update(JSON.stringify(plans)).digest("hex");
export class StatisticsFleet {
  constructor({ authManager, plans = process.env.STATISTICS_PROFILES_JSON === undefined ? null : JSON.parse(process.env.STATISTICS_PROFILES_JSON),
    stateDirectory = path.dirname(config.dbPath), schedulerFactory = options => new StatisticsScheduler(options) } = {}) {
    if (plans !== null && (!Array.isArray(plans) || plans.length > 20)) throw Error("Invalid statistics policies.");
    this.authManager = authManager; this.plans = plans; this.directory = stateDirectory;
    this.policyReady = config.readOnly; this.policyError = false; this.stopped = false;
    this.schedulers = plans === null ? [schedulerFactory({ authManager })] : plans.filter(p => p.enabled).map(p => {
      if (p.workerWebId !== config.workerWebId) throw Error("Statistics worker identity does not match its credentials.");
      return schedulerFactory({ authManager, statisticsConfig: { ...config.statistics, ...p,
        eventSourcesConfigured: true, eventSourcesConfigurationValid: true,
        includeLegacyEventSource: p.podBaseUrl === config.statistics.podBaseUrl && config.statistics.includeLegacyEventSource } });
    });
  }
  getHealth() {
    if (this.plans === null) return this.schedulers[0].getHealth();
    const states = this.schedulers.map(s => s.getHealth());
    return { enabled: states.length > 0, ok: this.policyReady && states.every(s => s.ok),
      running: states.some(s => s.running), status: this.policyError ? "error" : !this.policyReady ? "waiting" : states.some(s => !s.ok) ? "waiting" : states.some(s => s.status === "partial") ? "partial" : "ok",
      lastError: this.policyError ? "Statistics permissions could not be reconciled." : null };
  }
  getPolicyHealth() {
    return { configured: this.plans !== null, ready: this.policyReady,
      fingerprint: this.plans === null ? null : statisticsFingerprint(this.plans) };
  }
  async reconcile() {
    const file = path.join(this.directory, "statistics-policy.json");
    const journal = path.join(this.directory, "statistics-policy-targets.json");
    let previous;
    try { previous = JSON.parse(await fs.readFile(file, "utf8")); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      previous = config.statistics.podBaseUrl ? [{ podBaseUrl: config.statistics.podBaseUrl, adminWebIds: config.statistics.adminWebIds }] : [];
    }
    // Remember every touched destination before changing rights, including a
    // partially applied new destination. A rollback then revokes those grants.
    try { previous.push(...JSON.parse(await fs.readFile(journal, "utf8"))); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    previous = [...new Map(previous.map(p => [p.podBaseUrl, p])).values()];
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const targets = [...new Map([...previous, ...this.plans].map(p => [p.podBaseUrl, p])).values()];
    await fs.writeFile(journal + ".next", JSON.stringify(targets), { mode: 0o600 });
    await fs.rename(journal + ".next", journal);
    const nextBases = new Set(this.plans.map(p => p.podBaseUrl));
    const retired = previous.filter(p => !nextBases.has(p.podBaseUrl)).map(p => ({ ...p, adminWebIds: [], retired: true }));
    if (this.plans.length || retired.length) await this.authManager.runWithServiceFetch(async solidFetch => {
      const backup = path.join(this.directory, "statistics-acl-backups", statisticsFingerprint(this.plans));
      await fs.mkdir(backup, { recursive: true, mode: 0o700 });
      for (const plan of [...retired, ...this.plans]) {
        const base = normalizeSafeStatisticsContainerUrl(plan.podBaseUrl)?.href;
        if (!base) throw Error("Unsafe statistics destination.");
        const fetcher = async (url, init = {}) => {
          if (!isStatisticsUrlWithinBase(url, base, { allowBase: true })) throw Error("Statistics request escaped its destination.");
          if (init.method === "PUT" && new URL(url).pathname.endsWith(".acl")) {
            const old = await solidFetch(url, { headers: { Accept: "text/turtle" }, redirect: "error", signal: AbortSignal.timeout(15000) });
            if (!old.ok && old.status !== 404) throw Error("Statistics ACL backup failed.");
            const data = JSON.stringify({ url, status: old.status, turtle: old.ok ? await old.text() : null });
            const name = path.join(backup, createHash("sha256").update(url).digest("hex") + ".json");
            try { await fs.writeFile(name, data, { flag: "wx", mode: 0o600 }); } catch (e) { if (e.code !== "EEXIST") throw e; }
          }
          return solidFetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(15000) });
        };
        const present = await fetcher(base, { method: "HEAD" });
        if (plan.retired && present.status === 404) continue;
        if (!present.ok && present.status !== 404) throw Error("Statistics destination unavailable.");
        await ensureStatisticsContainers(base, fetcher, { includeLegacyDownloads: true });
        await reconcileStatisticsAcl(base, fetcher, config.workerWebId, plan.adminWebIds, { includeLegacyDownloads: true });
      }
    }, { retryOnAuthError: true });
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temp = file + ".next"; await fs.writeFile(temp, JSON.stringify(this.plans), { mode: 0o600 }); await fs.rename(temp, file);
    await fs.unlink(journal);
    this.policyReady = true; this.policyError = false;
  }
  start() {
    if (this.plans === null) { this.schedulers[0].start(); return; }
    if (config.readOnly) return;
    const activate = async () => {
      try {
        await this.reconcile();
        if (!this.stopped) for (const scheduler of this.schedulers) scheduler.start();
      } catch {
        this.policyError = true;
        if (!this.stopped) this.retry = setTimeout(activate, 15000);
      }
    };
    void activate();
  }
  stop() { this.stopped = true; clearTimeout(this.retry); for (const scheduler of this.schedulers) scheduler.stop(); }
}
