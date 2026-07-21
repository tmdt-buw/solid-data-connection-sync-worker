import {
  getContainedResourceUrlAll,
  getSolidDataset,
  getThingAll,
  getUrlAll,
} from "@inrupt/solid-client";
import {
  isStatisticsUrlWithinBase,
  parseSafeStatisticsHttpUrl,
} from "./statisticsUrlSafety.js";

export const LEGACY_STATISTICS_CONTAINER_URL =
  "https://solid-community-server.tmdt.info/solidtestpod/statistics-local/";
export const ACTIVE_STATISTICS_CONTAINER_URL =
  "https://solid-community-server.tmdt.info/solidtestpod/statistics/";

const LDP_CONTAINS = "http://www.w3.org/ns/ldp#contains";
const DEFAULT_MAX_RESOURCES = 10_000;
const DEFAULT_MAX_DEPTH = 64;

const statusOf = (error) =>
  error?.statusCode || error?.response?.status || error?.status || 0;

export class LegacyStatisticsCleanupSafetyError extends Error {
  constructor(message) {
    super(message);
    this.name = "LegacyStatisticsCleanupSafetyError";
  }
}

const safetyError = (message) =>
  new LegacyStatisticsCleanupSafetyError(message);

const normalizedContainerPath = (url) =>
  `${url.pathname.replace(/\/+$/, "")}/`;

const isAccessControlResource = (url) => {
  const lastSegment = url.pathname.split("/").filter(Boolean).pop() || "";
  return lastSegment === ".acl" || lastSegment.endsWith(".acl") ||
    lastSegment === ".acr" || lastSegment.endsWith(".acr");
};

function requireExactLegacyRoot(value) {
  if (value !== LEGACY_STATISTICS_CONTAINER_URL) {
    throw safetyError(
      `Cleanup target must be exactly ${LEGACY_STATISTICS_CONTAINER_URL}`
    );
  }
  return new URL(LEGACY_STATISTICS_CONTAINER_URL);
}

function requireSafeContainedUrl(value, parentUrl, rootUrl) {
  const candidate = parseSafeStatisticsHttpUrl(value);
  if (!candidate || candidate.search || candidate.hash) {
    throw safetyError(`Unsafe contained resource reference: ${String(value)}`);
  }
  if (
    candidate.origin !== rootUrl.origin ||
    !isStatisticsUrlWithinBase(candidate.href, rootUrl.href) ||
    candidate.href === rootUrl.href
  ) {
    throw safetyError(`Contained resource escapes the legacy container: ${candidate.href}`);
  }

  const parentPath = normalizedContainerPath(parentUrl);
  if (!candidate.pathname.startsWith(parentPath)) {
    throw safetyError(`Contained resource escapes its parent container: ${candidate.href}`);
  }
  const relativePath = candidate.pathname.slice(parentPath.length);
  const childName = relativePath.endsWith("/")
    ? relativePath.slice(0, -1)
    : relativePath;
  if (!childName || childName.includes("/")) {
    throw safetyError(`Contained resource is not a direct child: ${candidate.href}`);
  }
  if (isAccessControlResource(candidate)) {
    throw safetyError(
      `Access-control resources are never deleted directly: ${candidate.href}`
    );
  }
  return candidate;
}

function requireManagedRequestUrl(value, rootUrl, { allowRoot = false } = {}) {
  const candidate = parseSafeStatisticsHttpUrl(value);
  if (
    !candidate ||
    candidate.search ||
    candidate.hash ||
    candidate.origin !== rootUrl.origin ||
    !isStatisticsUrlWithinBase(candidate.href, rootUrl.href, { allowBase: allowRoot }) ||
    (!allowRoot && candidate.href === rootUrl.href)
  ) {
    throw safetyError(`Cleanup request escaped the legacy container: ${String(value)}`);
  }
  if (candidate.href !== rootUrl.href && isAccessControlResource(candidate)) {
    throw safetyError(
      `Access-control resources are never requested directly: ${candidate.href}`
    );
  }
  return candidate.href;
}

function collectContainedUrls(dataset) {
  const urls = new Set(getContainedResourceUrlAll(dataset));
  for (const thing of getThingAll(dataset, { acceptBlankNodes: true })) {
    for (const value of getUrlAll(thing, LDP_CONTAINS)) urls.add(value);
  }
  return [...urls].sort((left, right) => left.localeCompare(right));
}

function guardedFetch(fetch, rootUrl) {
  return async (url, options = {}) => {
    const requestUrl = requireManagedRequestUrl(url, rootUrl, { allowRoot: true });
    return fetch(requestUrl, { ...options, redirect: "manual" });
  };
}

export function validateLegacyCleanupRuntime({
  activeStatisticsBaseUrl,
  workerWebId,
  workerOidcIssuer,
  workerClientId,
  workerClientSecret,
} = {}) {
  if (activeStatisticsBaseUrl !== ACTIVE_STATISTICS_CONTAINER_URL) {
    throw safetyError(
      `STATISTICS_POD_BASE_URL must be exactly ${ACTIVE_STATISTICS_CONTAINER_URL}`
    );
  }
  if (!workerWebId || !workerOidcIssuer || !workerClientId || !workerClientSecret) {
    throw safetyError(
      "The configured worker WebID and all worker OIDC service credentials are required."
    );
  }
  for (const [label, value] of [
    ["WORKER_WEBID", workerWebId],
    ["WORKER_OIDC_ISSUER", workerOidcIssuer],
  ]) {
    const url = parseSafeStatisticsHttpUrl(value);
    if (!url || url.search) {
      throw safetyError(`${label} must be a safe HTTPS URL.`);
    }
  }
}

export function validateLegacyCleanupRequest({
  execute = false,
  confirmation = "",
  runtime,
  target = LEGACY_STATISTICS_CONTAINER_URL,
} = {}) {
  requireExactLegacyRoot(target);
  validateLegacyCleanupRuntime(runtime);
  if (execute && confirmation !== LEGACY_STATISTICS_CONTAINER_URL) {
    throw safetyError(
      `Execution requires --confirm=${LEGACY_STATISTICS_CONTAINER_URL}`
    );
  }
}

export function parseLegacyCleanupArgs(args = []) {
  let execute = false;
  let explicitDryRun = false;
  let confirmation = "";
  let help = false;

  for (const arg of args) {
    if (arg === "--execute") {
      if (execute) throw safetyError("--execute may only be provided once.");
      execute = true;
    } else if (arg === "--dry-run") {
      if (explicitDryRun) throw safetyError("--dry-run may only be provided once.");
      explicitDryRun = true;
    } else if (arg.startsWith("--confirm=")) {
      if (confirmation) throw safetyError("--confirm may only be provided once.");
      confirmation = arg.slice("--confirm=".length);
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw safetyError(`Unknown argument: ${arg}`);
    }
  }
  if (execute && explicitDryRun) {
    throw safetyError("--execute and --dry-run cannot be combined.");
  }
  return { execute, confirmation, help };
}

export async function buildLegacyStatisticsCleanupPlan(
  fetch,
  {
    target = LEGACY_STATISTICS_CONTAINER_URL,
    maxResources = DEFAULT_MAX_RESOURCES,
    maxDepth = DEFAULT_MAX_DEPTH,
  } = {}
) {
  const rootUrl = requireExactLegacyRoot(target);
  const safeFetch = guardedFetch(fetch, rootUrl);
  const visited = new Set();
  const entries = [];

  const visit = async (containerUrl, depth, { root = false } = {}) => {
    if (depth > maxDepth) {
      throw safetyError(`Legacy container nesting exceeds ${maxDepth} levels.`);
    }
    if (visited.has(containerUrl.href)) {
      throw safetyError(`Cyclic or duplicate container reference: ${containerUrl.href}`);
    }
    visited.add(containerUrl.href);

    let dataset;
    try {
      dataset = await getSolidDataset(containerUrl.href, { fetch: safeFetch });
    } catch (error) {
      if (root && statusOf(error) === 404) return false;
      throw error;
    }

    for (const rawChildUrl of collectContainedUrls(dataset)) {
      const childUrl = requireSafeContainedUrl(rawChildUrl, containerUrl, rootUrl);
      if (entries.length + visited.size >= maxResources) {
        throw safetyError(`Legacy cleanup exceeds the ${maxResources}-resource limit.`);
      }
      if (childUrl.pathname.endsWith("/")) {
        await visit(childUrl, depth + 1);
      } else {
        entries.push({ kind: "resource", url: childUrl.href });
      }
    }
    entries.push({ kind: "container", url: containerUrl.href });
    return true;
  };

  const exists = await visit(rootUrl, 0, { root: true });
  return {
    target: rootUrl.href,
    exists,
    entries: exists ? entries : [],
  };
}

async function deletePlannedEntries(plan, fetch) {
  const rootUrl = requireExactLegacyRoot(plan?.target);
  const safeFetch = guardedFetch(fetch, rootUrl);
  const seen = new Set();

  if (!plan.exists) return { deleted: 0, alreadyMissing: 0 };
  if (!Array.isArray(plan.entries) || !plan.entries.length) {
    throw safetyError("The cleanup plan is missing its legacy root container.");
  }
  if (plan.entries.at(-1)?.url !== rootUrl.href) {
    throw safetyError("The legacy root container must be deleted last.");
  }

  let deleted = 0;
  let alreadyMissing = 0;
  for (const entry of plan.entries) {
    if (!entry || !["resource", "container"].includes(entry.kind)) {
      throw safetyError("The cleanup plan contains an invalid entry.");
    }
    const url = requireManagedRequestUrl(entry.url, rootUrl, { allowRoot: true });
    if (seen.has(url)) throw safetyError(`Duplicate cleanup plan entry: ${url}`);
    seen.add(url);
    if ((entry.kind === "container") !== url.endsWith("/")) {
      throw safetyError(`Cleanup plan resource type does not match its URL: ${url}`);
    }
    const response = await safeFetch(url, { method: "DELETE" });
    if (response.status === 404) {
      alreadyMissing += 1;
      continue;
    }
    if (!response.ok) {
      throw new Error(`Legacy statistics resource could not be deleted (${response.status}): ${url}`);
    }
    deleted += 1;
  }
  return { deleted, alreadyMissing };
}

export async function runLegacyStatisticsCleanup({
  fetch,
  execute = false,
  confirmation = "",
  runtime,
  target = LEGACY_STATISTICS_CONTAINER_URL,
} = {}) {
  validateLegacyCleanupRequest({ execute, confirmation, runtime, target });
  if (typeof fetch !== "function") throw safetyError("An authenticated fetch is required.");

  const plan = await buildLegacyStatisticsCleanupPlan(fetch, { target });
  if (!execute) return { mode: "dry-run", plan };
  const result = await deletePlannedEntries(plan, fetch);
  return { mode: "execute", plan, ...result };
}
