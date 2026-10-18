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
const statisticsScheduler = new StatisticsFleet({ authManager });
const environmentalScenarioScheduler = new EnvironmentalScenarioScheduler({
  store,
  authManager,
});
const registrationSyncTimers = new Map();
const publicCacheScheduler = new PublicCacheScheduler();
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

const app = express();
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
app.use(checkOrigin);
app.use((req, res, next) => {
  if (config.readOnly && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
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
    scheduler.runOne(participant.webId).catch((error) => {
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
  });
});

app.post("/participants/sync", async (req, res) => {
  const webId = String(req.body?.webId || req.query.webId || "").trim();
  if (!webId) return res.status(400).json({ error: "webId is required." });

  try {
    const status = await scheduler.runOne(webId);
    return res.json({ ok: true, webId, status });
  } catch (error) {
    return res.status(400).json({ error: error?.message || String(error) });
  }
});

app.delete("/participants", (req, res) => {
  const webId = String(req.body?.webId || req.query.webId || "").trim();
  if (!webId) return res.status(400).json({ error: "webId is required." });

  store.setParticipantEnabled(webId, false);
  return res.json({ ok: true, webId, enabled: false });
});

app.listen(config.port, () => {
  console.log(`solid-data-connection-sync-worker listening on ${config.port}`);
  console.log(`sync tick: ${config.syncTickSeconds}s`);
  if (!config.readOnly) {
    scheduler.start();
    statisticsScheduler.start();
    environmentalScenarioScheduler.start();
  }
  publicCacheScheduler.start();
});

process.on("SIGTERM", () => {
  scheduler.stop();
  statisticsScheduler.stop();
  environmentalScenarioScheduler.stop();
  publicCacheScheduler.stop();
  process.exit(0);
});
