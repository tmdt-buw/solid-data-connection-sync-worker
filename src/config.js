const env = (...names) => {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && value !== "") return value;
  }
  return "";
};

const integerEnv = (
  names,
  fallback,
  { min = 0, max = Number.POSITIVE_INFINITY } = {}
) => {
  const raw = env(...(Array.isArray(names) ? names : [names]));
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
};

const listEnv = (name) =>
  String(process.env[name] || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

const booleanEnv = (name, fallback = false) => {
  const raw = String(process.env[name] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  return fallback;
};

const jsonArrayEnv = (name) => {
  const raw = String(process.env[name] || "").trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const STATISTICS_EVENT_SOURCE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const isValidStatisticsEventSourceId = (value) =>
  STATISTICS_EVENT_SOURCE_ID.test(String(value || "").trim());

export const parseStatisticsEventSources = (rawValue) => {
  const raw = String(rawValue || "").trim();
  if (!raw) return { configured: false, valid: true, sources: [] };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { configured: true, valid: false, sources: [] };
  }
  if (!Array.isArray(parsed)) {
    return { configured: true, valid: false, sources: [] };
  }
  if (!parsed.length) {
    return { configured: false, valid: true, sources: [] };
  }
  const sources = [];
  const ids = new Set();
  const urls = new Set();
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { configured: true, valid: false, sources: [] };
    }
    const id = String(entry.id || "").trim();
    const label = String(entry.label || entry.id || "").trim();
    const url = normalizeContainerUrl(entry.url);
    if (
      !isValidStatisticsEventSourceId(id) ||
      id.toLowerCase() === "legacy" ||
      !label ||
      !url
    ) {
      return { configured: true, valid: false, sources: [] };
    }
    if (urls.has(url)) {
      return { configured: true, valid: false, sources: [] };
    }
    if (ids.has(id)) {
      return { configured: true, valid: false, sources: [] };
    }
    ids.add(id);
    urls.add(url);
    sources.push({ id, label, url });
  }
  return { configured: true, valid: true, sources };
};

const normalizeContainerUrl = (value) => {
  try {
    const url = new URL(String(value || "").trim());
    if (!['http:', 'https:'].includes(url.protocol)) return "";
    url.hash = "";
    url.search = "";
    return `${url.href.replace(/\/+$/, "")}/`;
  } catch {
    return "";
  }
};

const normalizeEnvironmentalHttpsUrl = (
  value,
  { allowHash = false, container = false } = {}
) => {
  try {
    const url = new URL(String(value || "").trim());
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      (!allowHash && url.hash)
    ) {
      return "";
    }
    if (container) {
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
    }
    return url.href;
  } catch {
    return "";
  }
};

export const normalizeRelativeResourcePath = (value) => {
  const raw = String(value || "").trim().replace(/\\/g, "/");
  if (!raw || raw.startsWith("/") || raw.includes("?") || raw.includes("#")) {
    return "";
  }
  const segments = raw.split("/");
  if (segments.some((segment) => !segment)) return "";
  for (const segment of segments) {
    let decoded;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return "";
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return "";
    }
  }
  try {
    const probe = new URL(raw, "https://example.invalid/");
    if (probe.origin !== "https://example.invalid" || probe.pathname.startsWith("//")) {
      return "";
    }
  } catch {
    return "";
  }
  return segments.join("/");
};

const normalizeRegistries = (entries, { strict = false } = {}) => {
  const registries = entries.map((entry, index) => {
    const source = typeof entry === "string" ? { url: entry } : entry || {};
    const url = normalizeContainerUrl(source.url);
    if (!url) return null;
    let fallbackId = `registry-${index + 1}`;
    try {
      fallbackId = new URL(url).pathname.split("/").filter(Boolean).pop() || fallbackId;
    } catch {
      // The URL was already validated above.
    }
    const id = String(source.id || fallbackId).trim();
    if (
      strict &&
      (!isValidStatisticsEventSourceId(id) || id.toLowerCase() === "legacy")
    ) {
      return null;
    }
    return {
      id,
      label: String(source.label || source.name || source.id || fallbackId).trim(),
      url,
    };
  }).filter(Boolean);
  if (!strict) return registries;
  return registries.filter(
    (entry, index, all) =>
      all.findIndex(
        (candidate) => candidate.id === entry.id || candidate.url === entry.url
      ) === index
  );
};

export const resolveEnvironmentalRegistries = (
  environmentalEntries,
  statisticsEntries
) => {
  const dedicated = normalizeRegistries(environmentalEntries || [], {
    strict: true,
  });
  return dedicated.length
    ? dedicated
    : normalizeRegistries(statisticsEntries || [], { strict: true });
};

const statisticsRegistries = normalizeRegistries(
  jsonArrayEnv("STATISTICS_REGISTRIES_JSON")
);
const environmentalRegistries = resolveEnvironmentalRegistries(
  jsonArrayEnv("ENVIRONMENTAL_SCENARIO_REGISTRIES_JSON"),
  jsonArrayEnv("STATISTICS_REGISTRIES_JSON")
);

const statisticsEventSources = parseStatisticsEventSources(
  process.env.STATISTICS_EVENT_SOURCES_JSON
);

export const config = {
  readOnly: booleanEnv("WORKER_READ_ONLY", false),
  connectionNamespace: /^[a-z0-9-]{1,32}$/.test(process.env.WORKER_CONNECTION_NAMESPACE || "") ? process.env.WORKER_CONNECTION_NAMESPACE : "",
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
  publicCache: {
    registries: process.env.PUBLIC_CACHE_REGISTRIES_JSON !== undefined
      ? normalizeRegistries(jsonArrayEnv("PUBLIC_CACHE_REGISTRIES_JSON"), { strict: true })
      : statisticsRegistries,
    enabled: booleanEnv("PUBLIC_CACHE_ENABLED", true),
    monitoringIntervalMs: integerEnv("PUBLIC_CACHE_MONITORING_REFRESH_SECONDS", 3600, { min: 60, max: 86400 }) * 1000,
    catalogIntervalMs: integerEnv("PUBLIC_CACHE_CATALOG_REFRESH_SECONDS", 300, { min: 30, max: 3600 }) * 1000,
    refreshTimeoutMs: integerEnv("PUBLIC_CACHE_REFRESH_TIMEOUT_SECONDS", 120, { min: 15, max: 300 }) * 1000,
  },
  environmentalScenario: {
    legacyContinuousWebIds: jsonArrayEnv("ENVIRONMENTAL_SCENARIO_LEGACY_CONTINUOUS_WEBIDS_JSON")
      .map((value) => normalizeEnvironmentalHttpsUrl(value, { allowHash: true }))
      .filter(Boolean),
    enabled: booleanEnv("ENVIRONMENTAL_SCENARIO_ENABLED", false),
    pollSeconds: integerEnv("ENVIRONMENTAL_SCENARIO_POLL_SECONDS", 30, {
      min: 10,
    }),
    ownerWebId: normalizeEnvironmentalHttpsUrl(
      process.env.ENVIRONMENTAL_SCENARIO_OWNER_WEBID,
      { allowHash: true }
    ),
    markerUrl: normalizeEnvironmentalHttpsUrl(
      process.env.ENVIRONMENTAL_SCENARIO_MARKER_URL
    ),
    dataUrlPrefix: normalizeEnvironmentalHttpsUrl(
      process.env.ENVIRONMENTAL_SCENARIO_DATA_URL_PREFIX,
      { container: true }
    ),
    registries: environmentalRegistries,
    minDonorsPerRoute: integerEnv(
      "ENVIRONMENTAL_SCENARIO_MIN_DONORS_PER_ROUTE",
      1,
      { min: 1 }
    ),
    maxBytes: integerEnv("ENVIRONMENTAL_SCENARIO_MAX_BYTES", 2_097_152, {
      min: 1024,
    }),
    requestTimeoutMs: integerEnv(
      "ENVIRONMENTAL_SCENARIO_REQUEST_TIMEOUT_MS",
      20_000,
      { min: 1000 }
    ),
    maxRegistriesPerPoll: integerEnv(
      "ENVIRONMENTAL_SCENARIO_MAX_REGISTRIES_PER_POLL",
      8,
      { min: 1, max: 32 }
    ),
    maxRegistryEntriesPerPoll: integerEnv(
      "ENVIRONMENTAL_SCENARIO_MAX_REGISTRY_ENTRIES_PER_POLL",
      64,
      { min: 2, max: 512 }
    ),
    maxRegistryMembersPerPoll: integerEnv(
      "ENVIRONMENTAL_SCENARIO_MAX_REGISTRY_MEMBERS_PER_POLL",
      32,
      { min: 2, max: 256 }
    ),
    discoveryTimeoutMs: integerEnv(
      "ENVIRONMENTAL_SCENARIO_DISCOVERY_TIMEOUT_MS",
      25_000,
      { min: 1000, max: 60_000 }
    ),
  },
  statistics: {
    enabled: booleanEnv("STATISTICS_ENABLED", false),
    podBaseUrl: normalizeContainerUrl(process.env.STATISTICS_POD_BASE_URL),
    adminWebIds: jsonArrayEnv("STATISTICS_ADMIN_WEBIDS_JSON")
      .map((value) => String(value || "").trim())
      .filter(Boolean),
    hmacSecret: String(process.env.STATISTICS_HMAC_SECRET || ""),
    hmacVersion: String(process.env.STATISTICS_HMAC_VERSION || "v1").trim() || "v1",
    registries: statisticsRegistries,
    eventSources: statisticsEventSources.sources,
    eventSourcesConfigured: statisticsEventSources.configured,
    eventSourcesConfigurationValid: statisticsEventSources.valid,
    includeLegacyEventSource: booleanEnv(
      "STATISTICS_INCLUDE_LEGACY_EVENT_SOURCE",
      true
    ),
    refreshIntervalMinutes: integerEnv(
      "STATISTICS_REFRESH_INTERVAL_MINUTES",
      15,
      { min: 1 }
    ),
    timezone: String(process.env.STATISTICS_TIMEZONE || "Europe/Berlin").trim(),
    retentionMonths: integerEnv("STATISTICS_RETENTION_MONTHS", 24, { min: 1 }),
    rawEventRetentionDays: integerEnv(
      "STATISTICS_RAW_EVENT_RETENTION_DAYS",
      90,
      { min: 1 }
    ),
    requestTimeoutMs: integerEnv(
      "STATISTICS_REQUEST_TIMEOUT_MS",
      20000,
      { min: 1000 }
    ),
    activityResourcePath: normalizeRelativeResourcePath(
      process.env.STATISTICS_ACTIVITY_RESOURCE_PATH ||
        "statistics/activity/activity.ttl"
    ),
  },
};

export const syncIntervalMinutes = Math.max(
  1,
  Math.round(config.syncTickSeconds / 60)
);
