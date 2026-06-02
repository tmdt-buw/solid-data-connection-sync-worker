const integerEnv = (name, fallback, { min = 0 } = {}) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) return fallback;
  return value;
};

const listEnv = (name) =>
  String(process.env[name] || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

export const config = {
  port: integerEnv("PORT", 8080, { min: 1 }),
  dbPath: process.env.WORKER_DB_PATH || "/data/participants.sqlite",
  dbSecret: process.env.WORKER_DB_SECRET || "",
  syncTickSeconds: integerEnv("WORKER_SYNC_TICK_SECONDS", 300, { min: 10 }),
  requestTimeoutMs: integerEnv("WORKER_REQUEST_TIMEOUT_MS", 20000, {
    min: 1000,
  }),
  authMode: (process.env.WORKER_AUTH_MODE || "service").toLowerCase(),
  workerWebId: process.env.WORKER_WEBID || "",
  workerOidcIssuer: process.env.WORKER_OIDC_ISSUER || "",
  workerClientId: process.env.WORKER_CLIENT_ID || "",
  workerClientSecret: process.env.WORKER_CLIENT_SECRET || "",
  allowedOrigins: listEnv("WORKER_ALLOWED_ORIGINS"),
};

export const syncIntervalMinutes = Math.max(
  1,
  Math.round(config.syncTickSeconds / 60)
);
