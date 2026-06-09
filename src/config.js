const env = (...names) => {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && value !== "") return value;
  }
  return "";
};

const integerEnv = (names, fallback, { min = 0 } = {}) => {
  const raw = env(...(Array.isArray(names) ? names : [names]));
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
  dbSecret: env("WORKER_DB_SECRET", "SOLID_SYNC_WORKER_DB_SECRET"),
  syncTickSeconds: integerEnv("WORKER_SYNC_TICK_SECONDS", 600, { min: 10 }),
  requestTimeoutMs: integerEnv("WORKER_REQUEST_TIMEOUT_MS", 20000, {
    min: 1000,
  }),
  authMode: (process.env.WORKER_AUTH_MODE || "service").toLowerCase(),
  workerWebId: env("WORKER_WEBID", "SOLID_SYNC_WORKER_WEBID"),
  workerOidcIssuer: env("WORKER_OIDC_ISSUER", "SOLID_SYNC_WORKER_OIDC_ISSUER"),
  workerClientId: env("WORKER_CLIENT_ID", "SOLID_SYNC_WORKER_CLIENT_ID"),
  workerClientSecret: env(
    "WORKER_CLIENT_SECRET",
    "SOLID_SYNC_WORKER_CLIENT_SECRET"
  ),
  allowedOrigins: listEnv("WORKER_ALLOWED_ORIGINS"),
};

export const syncIntervalMinutes = Math.max(
  1,
  Math.round(config.syncTickSeconds / 60)
);
