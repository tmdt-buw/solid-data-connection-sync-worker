import { ResourceMoves, registerResourceMoveRoutes, MOVE_BUSY } from './resourceMoves.js';
import { registerPublicDataRoutes } from './publicDataApi.js';
import { registerGoogleHealthRoutes } from './googleHealthRoutes.js';
import { localGoogleOAuthPreviewEnabled, isLocalGoogleOAuthPreviewWrite } from './googleHealthLocalPreview.js';
import { registerGoogleHealthActivationRoutes } from './googleHealthActivation.js';
import { registerGoogleHealthProvisioningRoutes } from './googleHealthProvisioning.js';
import path from 'node:path';
import { ManagedImports, registerImportRoutes } from './managedImports.js';
import { StreamStore } from './streamStore.js';
import { StreamSupervisor } from './streamSupervisor.js';
import { registerConnectionRoutes } from "./connectionApi.js";
import { StatisticsFleet } from "./statisticsFleet.js";
import { createParticipantAuthorization } from "./participantAuthorization.js";
import express from "express";
import { readFileSync } from "node:fs";
import { PublicCacheScheduler } from "./publicCacheScheduler.js";
import { registerPublicCacheRoutes } from "./publicCacheApi.js";
import { config, syncIntervalMinutes } from "./config.js";
import { WorkerDatabase } from "./db.js";
import { SolidAuthManager } from "./solidAuth.js";
import { SyncScheduler } from "./scheduler.js";
import {
  publicStatisticsHealth,
} from "./statisticsScheduler.js";
import { EnvironmentalScenarioScheduler } from "./environmentalScenarioScheduler.js";
import { environmentalScenarioResponse, registerSharedEnvironmentalScenarioRoute } from "./environmentalScenarioApi.js";

const store = new WorkerDatabase();
const authManager = new SolidAuthManager();
const scheduler = new SyncScheduler({ store, authManager });
const imports = new ManagedImports();
const streamStore = new StreamStore();
const streams = new StreamSupervisor({ participants: store, authManager, store: streamStore });
const resourceMoves = new ResourceMoves({ imports, scheduler, streams });
imports.resourceMoves = resourceMoves;
imports.store.resourceMoves = resourceMoves;
scheduler.resourceMoves = resourceMoves;
streams.resourceMoves = resourceMoves;
const statisticsScheduler = new StatisticsFleet({ authManager });
const environmentalScenarioScheduler = new EnvironmentalScenarioScheduler({
  store,
  authManager,
});
const registrationSyncTimers = new Map();
const publicCacheScheduler = new PublicCacheScheduler();
let relocationRefresh = null;
resourceMoves.onFinish = () => {
  if (relocationRefresh || !publicCacheScheduler.settings.enabled) return;
  // An already-running refresh may have read the old references. Follow it
  // with one fresh snapshot, coalescing simultaneous completed renames.
  relocationRefresh = Promise.resolve(publicCacheScheduler.jobs.get("catalog"))
    .catch(() => {}).then(() => publicCacheScheduler.refreshCatalogs())
    .catch(() => {}).finally(() => { relocationRefresh = null; });
};
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const localGoogleOAuthPreview = localGoogleOAuthPreviewEnabled();
const app = express();
// Only local reverse proxies (such as a localhost HTTPS tunnel) may supply forwarded scheme.
if (localGoogleOAuthPreview) app.set('trust proxy', 'loopback');
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));

function checkOrigin(req, res, next) {
  if (!config.allowedOrigins.length) return next();
  const origin = req.get("origin");
  if (!origin || config.allowedOrigins.includes(origin)) return next();
  return res.status(403).json({ error: "Origin is not allowed." });
}

registerSharedEnvironmentalScenarioRoute(app, environmentalScenarioScheduler, config.allowedOrigins);
registerPublicCacheRoutes(app, publicCacheScheduler, { version, allowedOrigins: config.allowedOrigins });
registerPublicDataRoutes(app, publicCacheScheduler, { allowedOrigins: config.allowedOrigins });
app.use(checkOrigin);
app.use((req, res, next) => {
  if (config.readOnly && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      !isLocalGoogleOAuthPreviewWrite(req, localGoogleOAuthPreview)) {
    return res.status(403).json({ error: 'This preview worker only provides public caches.' });
  }
  next();
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "solid-data-connection-sync-worker",
    version,
    publicCache: publicCacheScheduler.getHealth(),
    syncIntervalMinutes,
    authMode: config.authMode,
    dataConnection: { folderRename: true, managedImports: true, rest: true, originalFiles: true, streaming: true, streamIntervalSeconds: config.syncTickSeconds, encryptedCredentials: true, namespace: config.connectionNamespace || "production" },
    workerWebId: config.workerWebId,
    environmentalScenario: {
      enabled: config.environmentalScenario.enabled,
      pollSeconds: config.environmentalScenario.pollSeconds,
      ...environmentalScenarioScheduler.getHealth(),
    },
  });
});

app.get("/environmental/scenario", (req, res) => {
  res.set({
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "X-Content-Type-Options": "nosniff",
  });
  const response = environmentalScenarioResponse(
    environmentalScenarioScheduler,
    req.query.dataspaceId
  );
  res.status(response.status).json(response.body);
});

app.get("/statistics/health", (_req, res) => {
  res.json({
    service: "solid-dataspace-statistics",
    refreshIntervalMinutes: config.statistics.refreshIntervalMinutes,
    ...publicStatisticsHealth(statisticsScheduler.getHealth()),
    policy: statisticsScheduler.getPolicyHealth(),
  });
});

app.use("/participants", createParticipantAuthorization());
registerConnectionRoutes(app);
registerImportRoutes(app, imports);
registerResourceMoveRoutes(app, resourceMoves);
app.use("/participants", (req, res, next) => {
  if (req.method !== "GET" && resourceMoves.blocked(req.authenticatedWebId)) return res.status(409).json({ error: MOVE_BUSY });
  next();
});
const googleHealthStore = registerGoogleHealthRoutes(app, {
  dbFile: path.join(path.dirname(config.dbPath), 'google-health-oauth.sqlite'),
  clientId: process.env.GOOGLE_HEALTH_CLIENT_ID,
  clientSecret: process.env.GOOGLE_HEALTH_CLIENT_SECRET,
  redirectUri: process.env.GOOGLE_HEALTH_REDIRECT_URI,
  readOnly: config.readOnly && !localGoogleOAuthPreview,
});
if (!googleHealthStore) {
  app.get('/participants/google-health/status', (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ available: false, connected: false, namespace: config.connectionNamespace });
  });
}
imports.authorizationStore = googleHealthStore;
imports.googleClientSecret = process.env.GOOGLE_HEALTH_CLIENT_SECRET || '';
registerGoogleHealthActivationRoutes(app, imports);
registerGoogleHealthProvisioningRoutes(app, imports);

app.post("/participants", (req, res) => {
  const webId = String(req.body?.webId || "").trim();
  const oidcIssuer = String(req.body?.oidcIssuer || "").trim();
  if (!webId || !oidcIssuer) {
    return res.status(400).json({ error: "webId and oidcIssuer are required." });
  }

  const participant = store.upsertParticipant({
    webId,
    oidcIssuer,
    credentialId: req.body?.credentialId || "",
    credentialSecret: req.body?.credentialSecret || "",
    credentialResource: req.body?.credentialResource || "",
    connectionsContainerUrl: req.body?.connectionsContainerUrl || "",
    enabled: req.body?.enabled !== false,
  });

  const existingTimer = registrationSyncTimers.get(participant.webId);
  if (existingTimer) clearTimeout(existingTimer);
  const timer = setTimeout(() => {
    registrationSyncTimers.delete(participant.webId);
    streams.reconcileOne(participant.webId).catch(() => {});
    if (req.body?.streamsOnly !== true) scheduler.runOne(participant.webId).catch((error) => {
      console.error(
        `Registration sync failed for ${participant.webId}:`,
        error
      );
    });
  }, 1000);
  registrationSyncTimers.set(participant.webId, timer);

  return res.status(202).json({
    ok: true,
    webId: participant.webId,
    syncIntervalMinutes,
    status: store.getState(participant.webId),
  });
});

app.get("/participants/status", (req, res) => {
  const webId = String(req.query.webId || "").trim();
  if (!webId) return res.status(400).json({ error: "webId is required." });

  const participant = store.getParticipant(webId);
  if (!participant) return res.status(404).json({ error: "Not registered." });

  return res.json({
    ok: true,
    webId,
    enabled: participant.enabled,
    syncIntervalMinutes,
    status: store.getState(webId),
    streams: streams.status(webId),
    syncIntervalSeconds: config.syncTickSeconds,
  });
});

app.post("/participants/sync", async (req, res) => {
  const webId = String(req.body?.webId || req.query.webId || "").trim();
  if (!webId) return res.status(400).json({ error: "webId is required." });

  try {
    await streams.reconcileOne(webId);
    const status = req.body?.streamsOnly === true ? store.getState(webId) : await scheduler.runOne(webId);
    return res.json({ ok: true, webId, status });
  } catch (error) {
    return res.status(400).json({ error: error?.message || String(error) });
  }
});

app.delete("/participants", async (req, res) => {
  const webId = String(req.body?.webId || req.query.webId || "").trim();
  if (!webId) return res.status(400).json({ error: "webId is required." });

  store.setParticipantEnabled(webId, false);
  await streams.stopParticipant(webId);
  return res.json({ ok: true, webId, enabled: false });
});

app.listen(config.port, process.env.WORKER_HOST || '0.0.0.0', () => {
  console.log(`solid-data-connection-sync-worker listening on ${config.port}`);
  console.log(`sync tick: ${config.syncTickSeconds}s`);
  if (!config.readOnly) {
    scheduler.start();
    imports.start();
    streams.start();
    statisticsScheduler.start();
    environmentalScenarioScheduler.start();
  }
  publicCacheScheduler.start();
});

let shuttingDown=false;
async function shutdown(){
  if(shuttingDown)return;shuttingDown=true;
  googleHealthStore?.close();
  scheduler.stop();statisticsScheduler.stop();environmentalScenarioScheduler.stop();publicCacheScheduler.stop();
  for(const timer of registrationSyncTimers.values())clearTimeout(timer);
  await Promise.race([Promise.all([streams.stop(),imports.stop()]),new Promise(resolve=>setTimeout(resolve,7000))]);
  process.exit(0);
}
process.on('SIGTERM',shutdown);
process.on('SIGINT',shutdown);
