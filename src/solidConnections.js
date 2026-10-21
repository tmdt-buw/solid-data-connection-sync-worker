import { observationOptions, observationWindow } from './observationCore.js';
import { observationState, planObservationWrites, commitObservationPlan } from './observationStorage.js';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { appendHistory } from "./connectionHistory.js";
import { saveOriginalPayloads } from "./connectionPayloads.js";
import { config } from "./config.js";
import {
  addStringNoLocale,
  addUrl,
  createContainerAt,
  createSolidDataset,
  createThing,
  getContainedResourceUrlAll,
  getDatetime,
  getSolidDataset,
  getStringNoLocale,
  getStringNoLocaleAll,
  getThing,
  getThingAll,
  getUrl,
  getUrlAll,
  removeThing,
  saveSolidDatasetAt,
  setDatetime,
  setStringNoLocale,
  setThing,
  setUrl,
} from "@inrupt/solid-client";
import { createHash } from "node:crypto";
import { decryptManagerSecret } from "./secrets.js";
import {
  isStatisticsUrlWithinBase,
  normalizeSafeStatisticsContainerUrl,
  parseSafeStatisticsHttpUrl,
  UnsafeStatisticsUrlError,
} from "./statisticsUrlSafety.js";

const SDM_NS = "https://w3id.org/solid-dataspace-manager#";
const SDM_HOME_ASSISTANT_TYPE = `${SDM_NS}HomeAssistantConnection`;
const SDM_HOME_ASSISTANT_ENTITY_COLLECTION_TYPE = `${SDM_NS}HomeAssistantEntityCollection`;
const SDM_HOME_ASSISTANT_ENTITY_TYPE = `${SDM_NS}HomeAssistantEntity`;
const SDM_CUSTOM_CONNECTION_TYPE = `${SDM_NS}CustomConnection`;
const SDM_CONNECTION_ID = `${SDM_NS}connectionId`;
const SDM_CONNECTION_NAME = `${SDM_NS}connectionName`;
const SDM_CONNECTION_DESCRIPTION = `${SDM_NS}connectionDescription`;
const SDM_CONNECTION_URL = `${SDM_NS}connectionUrl`;
const SDM_CONNECTION_PORT = `${SDM_NS}connectionPort`;
const SDM_CONNECTION_ENDPOINT = `${SDM_NS}connectionEndpoint`;
const SDM_CONNECTION_STORAGE_DOCUMENT = `${SDM_NS}connectionStorageDocument`;
const SDM_CONNECTION_DATA_MODEL = `${SDM_NS}connectionDataModel`;
const SDM_CONNECTION_ACCESS_TOKEN = `${SDM_NS}encryptedAccessToken`;
const SDM_CONNECTION_METHOD = `${SDM_NS}connectionMethod`;
const SDM_CONNECTION_AUTH_TYPE = `${SDM_NS}connectionAuthType`;
const SDM_CONNECTION_AUTH_SECRET = `${SDM_NS}encryptedAuthSecret`;
const SDM_CONNECTION_AUTH_HEADER = `${SDM_NS}connectionAuthHeader`;
const SDM_CONNECTION_HEADERS = `${SDM_NS}connectionHeadersJson`;
const SDM_SELECTED_ENTITY = `${SDM_NS}selectedEntity`;
const SDM_ENTITY_ID = `${SDM_NS}entityId`;
const SDM_ENTITY_DOMAIN = `${SDM_NS}entityDomain`;
const SDM_ENTITY_NAME = `${SDM_NS}entityName`;
const SDM_ENTITY_STATE = `${SDM_NS}entityState`;
const SDM_ENTITY_UNIT = `${SDM_NS}entityUnit`;
const SDM_ENTITY_DEVICE_CLASS = `${SDM_NS}entityDeviceClass`;
const SDM_ENTITY_ATTRIBUTES = `${SDM_NS}entityAttributesJson`;
const SDM_OBSERVED_AT = `${SDM_NS}observedAt`;
const SDM_LAST_CHANGED = `${SDM_NS}lastChanged`;
const SDM_LAST_UPDATED = `${SDM_NS}lastUpdated`;
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const LDP_CONTAINS = "http://www.w3.org/ns/ldp#contains";
const DCTERMS_MODIFIED = "http://purl.org/dc/terms/modified";
const RDFS_LABEL = "http://www.w3.org/2000/01/rdf-schema#label";
const SOSA_NS = "http://www.w3.org/ns/sosa/";
const SOSA_OBSERVATION = `${SOSA_NS}Observation`;
const SOSA_OBSERVABLE_PROPERTY = `${SOSA_NS}ObservableProperty`;
const SOSA_OBSERVED_PROPERTY = `${SOSA_NS}observedProperty`;
const SOSA_HAS_SIMPLE_RESULT = `${SOSA_NS}hasSimpleResult`;
const SOSA_RESULT_TIME = `${SOSA_NS}resultTime`;
const HOME_ASSISTANT_SECRET_NAME = "homeassistant";
const HOME_ASSISTANT_LEGACY_ID = "homeassistant";
const CUSTOM_SECRET_PREFIX = "custom-connection";
const DEFAULT_HOME_ASSISTANT_DATA_MODEL = "sdm-entity-snapshot";
const SOLID_SYNC_JSON_DATA_MODEL = "solid-sync-json";
const LEGACY_TMDT_SOLID_ORIGIN = "https://tmdt-solid-community-server.de";
const CURRENT_TMDT_SOLID_HOST = "solid-community-server.tmdt.info";

export function canonicalizeRegistryMemberWebId(value) {
  const memberUrl = parseSafeStatisticsHttpUrl(value);
  if (!memberUrl || memberUrl.search) return "";

  if (memberUrl.origin === LEGACY_TMDT_SOLID_ORIGIN) {
    memberUrl.hostname = CURRENT_TMDT_SOLID_HOST;
    const migratedUrl = parseSafeStatisticsHttpUrl(memberUrl.href);
    if (!migratedUrl || migratedUrl.search) return "";
    return migratedUrl.href;
  }

  return memberUrl.href;
}

export function getPodRoot(webId) {
  const url = new URL(webId);
  const segments = url.pathname.split("/").filter(Boolean);
  const profileIndex = segments.indexOf("profile");
  const baseSegments =
    profileIndex > -1 ? segments.slice(0, profileIndex) : segments;
  const basePath = baseSegments.length ? `/${baseSegments.join("/")}/` : "/";
  return `${url.origin}${basePath}`;
}

const normalizeDataModel = (value) => {
  const model = String(value || "").trim();
  if (model === "sosa-observation" || model === SOLID_SYNC_JSON_DATA_MODEL) {
    return model;
  }
  return DEFAULT_HOME_ASSISTANT_DATA_MODEL;
};

export const getConnectionsContainerUrl = (webId) =>
  webId ? `${getPodRoot(webId)}connections/${config.connectionNamespace ? config.connectionNamespace + "/" : ""}` : "";

const slugifyConnectionId = (value) =>
  String(value || "homeassistant")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || HOME_ASSISTANT_LEGACY_ID;

const normalizeHomeAssistantConnectionId = (id) =>
  slugifyConnectionId(id || HOME_ASSISTANT_LEGACY_ID);

const getHomeAssistantSecretName = (id) => {
  const normalizedId = normalizeHomeAssistantConnectionId(id);
  return normalizedId === HOME_ASSISTANT_LEGACY_ID
    ? HOME_ASSISTANT_SECRET_NAME
    : `${HOME_ASSISTANT_SECRET_NAME}-${normalizedId}`;
};

const getHomeAssistantConnectionIdFromDocumentUrl = (documentUrl) => {
  const filename = String(documentUrl || "").split("/").pop() || "";
  if (filename === "homeassistant.ttl") return HOME_ASSISTANT_LEGACY_ID;
  const match = filename.match(/^homeassistant-(.+)\.ttl$/);
  return match ? normalizeHomeAssistantConnectionId(match[1]) : "";
};

const isHomeAssistantConnectionDocumentUrl = (documentUrl) => {
  const filename = String(documentUrl || "").split("/").pop() || "";
  if (filename === "homeassistant.ttl") return true;
  if (filename === "homeassistant-entities.ttl") return false;
  if (!/^homeassistant-.+\.ttl$/.test(filename)) return false;
  return !filename.startsWith("homeassistant-entities-");
};

const getHomeAssistantConnectionDocumentUrl = (
  webId,
  id = HOME_ASSISTANT_LEGACY_ID
) => {
  if (!webId) return "";
  const normalizedId = normalizeHomeAssistantConnectionId(id);
  const filename =
    normalizedId === HOME_ASSISTANT_LEGACY_ID
      ? "homeassistant.ttl"
      : `homeassistant-${normalizedId}.ttl`;
  return `${getConnectionsContainerUrl(webId)}${filename}`;
};

const getHomeAssistantEntitiesDocumentUrl = (
  webId,
  id = HOME_ASSISTANT_LEGACY_ID
) => {
  if (!webId) return "";
  const normalizedId = normalizeHomeAssistantConnectionId(id);
  const filename =
    normalizedId === HOME_ASSISTANT_LEGACY_ID
      ? "homeassistant-entities.ttl"
      : `homeassistant-entities-${normalizedId}.ttl`;
  return `${getConnectionsContainerUrl(webId)}${filename}`;
};

const getHomeAssistantSolidSyncDocumentUrl = (
  webId,
  id = HOME_ASSISTANT_LEGACY_ID
) => {
  if (!webId) return "";
  const normalizedId = normalizeHomeAssistantConnectionId(id);
  const filename =
    normalizedId === HOME_ASSISTANT_LEGACY_ID
      ? "homeassistant-solid-sync.json"
      : `homeassistant-solid-sync-${normalizedId}.json`;
  return `${getConnectionsContainerUrl(webId)}${filename}`;
};

const getCustomResponseDocumentUrl = (webId, id = "custom") =>
  webId
    ? `${getConnectionsContainerUrl(webId)}custom-${slugifyConnectionId(id)}-sync.json`
    : "";

const getHomeAssistantConnectionThingUrl = (
  webId,
  id = HOME_ASSISTANT_LEGACY_ID
) => {
  const documentUrl = getHomeAssistantConnectionDocumentUrl(webId, id);
  return documentUrl ? `${documentUrl}#it` : "";
};

const getHomeAssistantEntityCollectionThingUrlFromDocument = (documentUrl) =>
  documentUrl ? `${documentUrl}#it` : "";

const getHomeAssistantEntityThingUrl = (documentUrl, entityId) =>
  documentUrl && entityId
    ? `${documentUrl}#${encodeURIComponent(entityId)}`
    : "";

const getHomeAssistantObservablePropertyThingUrl = (documentUrl, entityId) =>
  documentUrl && entityId
    ? `${documentUrl}#property-${encodeURIComponent(entityId)}`
    : "";

const getContainerUrlForDocument = (documentUrl) =>
  documentUrl ? documentUrl.slice(0, documentUrl.lastIndexOf("/") + 1) : "";

const isAbsoluteUrl = (value) => {
  try {
    return Boolean(new URL(value));
  } catch {
    return false;
  }
};

const isCustomConnectionDocumentUrl = (documentUrl) => {
  const filename = String(documentUrl || "").split("/").pop() || "";
  return /^custom-.+\.ttl$/.test(filename);
};

const normalizeHttpMethod = (value) => {
  const method = String(value || "GET").trim().toUpperCase();
  return ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)
    ? method
    : "GET";
};

const normalizeAuthType = (value) => {
  const authType = String(value || "none").trim().toLowerCase();
  return ["none", "bearer", "api-key", "basic"].includes(authType) ? authType : "none";
};

const normalizeHeadersJson = (value) => {
  const raw = String(value || "").trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
      throw new Error("Additional headers must be a JSON object.");
    }
    return parsed;
  } catch {
    throw new Error("Custom API additional headers are not valid JSON.");
  }
};

function normalizeCustomStorageDocumentUrl(webId, storageDocumentUrl, id) {
  const fallback = getCustomResponseDocumentUrl(webId, id);
  const value = String(storageDocumentUrl || "").trim();
  if (!value) return fallback;
  if (isAbsoluteUrl(value)) {
    if (!isStatisticsUrlWithinBase(value, getPodRoot(webId))) throw new Error("Storage must stay within the participant Pod.");
    return value;
  }
  const target = new URL(value.replace(/^\/+/, ""), getPodRoot(webId)).href;
  if (!isStatisticsUrlWithinBase(target, getPodRoot(webId))) throw new Error("Storage must stay within the participant Pod.");
  return target;
}

function normalizeStorageDocumentUrl(
  webId,
  storageDocumentUrl,
  dataModel,
  id = HOME_ASSISTANT_LEGACY_ID
) {
  const fallback =
    normalizeDataModel(dataModel) === SOLID_SYNC_JSON_DATA_MODEL
      ? getHomeAssistantSolidSyncDocumentUrl(webId, id)
      : getHomeAssistantEntitiesDocumentUrl(webId, id);
  const value = String(storageDocumentUrl || "").trim();
  if (!value) return fallback;
  if (isAbsoluteUrl(value)) {
    if (!isStatisticsUrlWithinBase(value, getPodRoot(webId))) throw new Error("Storage must stay within the participant Pod.");
    return value;
  }
  const target = new URL(value.replace(/^\/+/, ""), getPodRoot(webId)).href;
  if (!isStatisticsUrlWithinBase(target, getPodRoot(webId))) throw new Error("Storage must stay within the participant Pod.");
  return target;
}

async function ensureContainerAtUrl(containerUrl, fetch) {
  if (!containerUrl) return;
  try {
    await getSolidDataset(containerUrl, { fetch });
  } catch (error) {
    const status = error?.statusCode || error?.response?.status;
    if (status !== 404) throw error;
    await createContainerAt(containerUrl, { fetch });
  }
}

const homeAssistantConnectionFromThing = (connectionThing, webId, documentUrl) => {
  if (!connectionThing) return null;

  const types = getUrlAll(connectionThing, RDF_TYPE);
  if (!types.includes(SDM_HOME_ASSISTANT_TYPE)) return null;

  const id =
    getStringNoLocale(connectionThing, SDM_CONNECTION_ID) ||
    getHomeAssistantConnectionIdFromDocumentUrl(documentUrl);
  if (!id) return null;

  const dataModel = normalizeDataModel(
    getStringNoLocale(connectionThing, SDM_CONNECTION_DATA_MODEL)
  );
  const storageDocumentUrl =
    getUrl(connectionThing, SDM_CONNECTION_STORAGE_DOCUMENT) ||
    normalizeStorageDocumentUrl(webId, "", dataModel, id);
  const encryptedAccessToken =
    getStringNoLocale(connectionThing, SDM_CONNECTION_ACCESS_TOKEN) || "";

  return {
    id,
    name: getStringNoLocale(connectionThing, SDM_CONNECTION_NAME) || "Home Assistant",
    url: getUrl(connectionThing, SDM_CONNECTION_URL) || "",
    port: getStringNoLocale(connectionThing, SDM_CONNECTION_PORT) || "443",
    endpoint: getUrl(connectionThing, SDM_CONNECTION_ENDPOINT) || "",
    storageDocumentUrl,
    dataModel,
    accessToken: decryptManagerSecret(
      encryptedAccessToken,
      webId,
      getHomeAssistantSecretName(id)
    ),
    selectedEntities:
      getStringNoLocaleAll(connectionThing, SDM_SELECTED_ENTITY) || [],
    options: normalizeHeadersJson(getStringNoLocale(connectionThing, `${SDM_NS}connectionOptionsJson`) || ""),
    documentUrl,
  };
};

export async function loadHomeAssistantConnection(
  webId,
  fetch,
  id = HOME_ASSISTANT_LEGACY_ID
) {
  const documentUrl = getHomeAssistantConnectionDocumentUrl(webId, id);
  const thingUrl = getHomeAssistantConnectionThingUrl(webId, id);
  const dataset = await getSolidDataset(documentUrl, { fetch });
  const connectionThing = getThing(dataset, thingUrl) || getThingAll(dataset)[0];
  return homeAssistantConnectionFromThing(connectionThing, webId, documentUrl);
}

export async function loadHomeAssistantConnections(webId, fetch) {
  const containerUrl = getConnectionsContainerUrl(webId);
  let containerDataset;
  try {
    containerDataset = await getSolidDataset(containerUrl, { fetch });
  } catch (error) {
    const status = error?.statusCode || error?.response?.status;
    if (status === 404) return [];
    throw error;
  }

  const resourceUrls = getContainedResourceUrlAll(containerDataset).filter(
    (url) => !url.endsWith("/") && isHomeAssistantConnectionDocumentUrl(url)
  );
  const connections = [];

  for (const resourceUrl of resourceUrls) {
    try {
      const dataset = await getSolidDataset(resourceUrl, { fetch });
      const thing = getThing(dataset, `${resourceUrl}#it`) || getThingAll(dataset)[0];
      const connection = homeAssistantConnectionFromThing(thing, webId, resourceUrl);
      if (connection) connections.push(connection);
    } catch {
      connections.push({ id: getHomeAssistantConnectionIdFromDocumentUrl(resourceUrl), name: "Home Assistant", selectedEntities: ["invalid"], loadError: "Connection settings could not be loaded or decrypted. Open the connection and save its credential again." });
    }
  }

  return connections.sort((a, b) => a.id.localeCompare(b.id));
}

const getCustomConnectionIdFromDocumentUrl = (documentUrl) => {
  const filename = String(documentUrl || "").split("/").pop() || "";
  return filename.replace(/^custom-/, "").replace(/\.ttl$/, "");
};

const customConnectionFromThing = (connectionThing, webId, documentUrl) => {
  if (!connectionThing) return null;

  const types = getUrlAll(connectionThing, RDF_TYPE);
  if (!types.includes(SDM_CUSTOM_CONNECTION_TYPE)) return null;

  const id =
    getStringNoLocale(connectionThing, SDM_CONNECTION_ID) ||
    getCustomConnectionIdFromDocumentUrl(documentUrl);
  if (!id) return null;

  const endpoint =
    getUrl(connectionThing, SDM_CONNECTION_ENDPOINT) ||
    getUrl(connectionThing, SDM_CONNECTION_URL) ||
    "";
  if (!endpoint) return null;

  const authType = normalizeAuthType(
    getStringNoLocale(connectionThing, SDM_CONNECTION_AUTH_TYPE)
  );
  const encryptedAuthSecret =
    getStringNoLocale(connectionThing, SDM_CONNECTION_AUTH_SECRET) || "";
  const storageDocumentUrl =
    getUrl(connectionThing, SDM_CONNECTION_STORAGE_DOCUMENT) ||
    normalizeCustomStorageDocumentUrl(webId, "", id);

  return {
    id,
    name: getStringNoLocale(connectionThing, SDM_CONNECTION_NAME) || id,
    description:
      getStringNoLocale(connectionThing, SDM_CONNECTION_DESCRIPTION) || "",
    url: getUrl(connectionThing, SDM_CONNECTION_URL) || endpoint,
    endpoint,
    method: normalizeHttpMethod(
      getStringNoLocale(connectionThing, SDM_CONNECTION_METHOD)
    ),
    authType,
    authSecret:
      encryptedAuthSecret && authType !== "none"
        ? decryptManagerSecret(
            encryptedAuthSecret,
            webId,
            `${CUSTOM_SECRET_PREFIX}-${id}`
          )
        : "",
    authHeader: getStringNoLocale(connectionThing, SDM_CONNECTION_AUTH_HEADER) || "",
    headers: normalizeHeadersJson(
      getStringNoLocale(connectionThing, SDM_CONNECTION_HEADERS) || ""
    ),
    storageDocumentUrl,
    options: normalizeHeadersJson(getStringNoLocale(connectionThing, `${SDM_NS}connectionOptionsJson`) || ""),
    documentUrl,
  };
};

export async function loadCustomConnections(webId, fetch) {
  const containerUrl = getConnectionsContainerUrl(webId);
  let containerDataset;
  try {
    containerDataset = await getSolidDataset(containerUrl, { fetch });
  } catch (error) {
    const status = error?.statusCode || error?.response?.status;
    if (status === 404) return [];
    throw error;
  }

  const resourceUrls = getContainedResourceUrlAll(containerDataset).filter(
    (url) => isStatisticsUrlWithinBase(url, containerUrl) && !url.endsWith("/") && isCustomConnectionDocumentUrl(url)
  );
  const connections = [];

  for (const resourceUrl of resourceUrls) {
    try {
      const dataset = await getSolidDataset(resourceUrl, { fetch });
      const thing =
        getThing(dataset, `${resourceUrl}#it`) || getThingAll(dataset)[0];
      const connection = customConnectionFromThing(thing, webId, resourceUrl);
      if (connection) connections.push(connection);
    } catch {
      // Ignore malformed Custom API connection documents.
    }
  }

  return connections.sort((a, b) => a.id.localeCompare(b.id));
}

const stringifyAttributes = (attributes) => {
  try {
    return JSON.stringify(attributes || {});
  } catch {
    return "{}";
  }
};

const setOptionalDatetime = (thing, predicate, value) => {
  if (!value) return thing;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return thing;
  return setDatetime(thing, predicate, date);
};

async function loadSolidSyncJsonDocument(documentUrl, fetch) {
  const response = await fetch(documentUrl, {
    method: "GET",
    headers: { Accept: "application/json" },
  });

  if (response.status === 404 || response.status === 204) return null;
  if (!response.ok) {
    throw new Error(`Solid Sync JSON could not be loaded (${response.status}).`);
  }

  const body = await response.text();
  if (!body.trim()) return null;
  return JSON.parse(body);
}

async function putSolidSyncJsonDocument(documentUrl, fetch, payload) {
  const response = await fetch(documentUrl, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload, null, 2),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      body
        ? `Solid Sync JSON could not be saved (${response.status}): ${body}`
        : `Solid Sync JSON could not be saved (${response.status}).`
    );
  }
}

function extractSolidSyncEntries(existing) {
  return Array.isArray(existing?.entries) ? [...existing.entries] : [];
}

function extractCustomApiEntries(existing) {
  if (!existing) return [];
  if (Array.isArray(existing?.entries)) return [...existing.entries];
  return [];
}

function getResourcePathForDocument(webId, documentUrl) {
  const podRoot = getPodRoot(webId);
  return documentUrl.startsWith(podRoot)
    ? documentUrl.slice(podRoot.length)
    : documentUrl;
}

function getUniqueMeasurementKey(entityId, usedKeys) {
  const base = String(entityId || "entity").replace(/[^a-zA-Z0-9_-]+/g, "_");
  let key = base || "entity";
  let index = 2;
  while (usedKeys.has(key)) {
    key = `${base}_${index}`;
    index += 1;
  }
  usedKeys.add(key);
  return key;
}

async function saveHomeAssistantSolidSyncJson(
  webId,
  fetch,
  documentUrl,
  entities,
  observedAt
) {
  const usedKeys = new Set();
  const measurements = {};

  entities.forEach((entity) => {
    const key = getUniqueMeasurementKey(entity.entityId, usedKeys);
    measurements[key] = {
      entity_id: entity.entityId,
      state: entity.state ?? "",
      attributes: entity.attributes || {},
      last_changed: entity.lastChanged || null,
      last_updated: entity.lastUpdated || null,
    };
  });

  await appendHistory(fetch, documentUrl, {
    profile: "Home Assistant Entities",
    resource_path: getResourcePathForDocument(webId, documentUrl),
    updated_at: observedAt.toISOString(),
  }, { captured_at: observedAt.toISOString(), measurements });
}

export async function customObservationWindow(webId, fetch, connection) {
  const options = observationOptions(connection.options);
  const indexUrl = normalizeCustomStorageDocumentUrl(webId, connection.storageDocumentUrl, connection.id) + '.observations.json';
  const { value } = await observationState(fetch, indexUrl, options);
  return options.incremental ? observationWindow(value, options) : null;
}
async function saveCustomObservations(webId, fetch, connection, response, observedAt) {
  const documentUrl = normalizeCustomStorageDocumentUrl(webId, connection.storageDocumentUrl, connection.id) + '.observations.json';
  const options = observationOptions(connection.options);
  const plan = await planObservationWrites(fetch, documentUrl, response.body, options, { window: response.window });
  await ensureContainerAtUrl(getContainerUrlForDocument(documentUrl), fetch);
  const parent = path.join(path.dirname(config.dbPath), 'observation-backups', createHash('sha256').update(documentUrl).digest('hex'));
  const folder = path.join(parent, new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID());
  await commitObservationPlan(fetch, plan, folder);
  try {
    const names = (await fs.readdir(parent)).filter(n => /^\d{4}-\d{2}-\d{2}T[0-9TZ-]+-[a-f0-9-]{36}$/.test(n)).sort().reverse();
    for (const name of names.slice(7)) await fs.rm(path.join(parent, name), { recursive: true });
  } catch { /* A verified write remains successful if retention is delayed. */ }
  return { documentUrl, count: plan.added, duplicates: plan.duplicates, observedAt };
}
export async function saveCustomApiResponse(
  webId,
  fetch,
  connection,
  response,
  observedAt = new Date()
) {
  if (response.storageMode === "observations") return saveCustomObservations(webId, fetch, connection, response, observedAt);
  const documentUrl = normalizeCustomStorageDocumentUrl(
    webId,
    connection?.storageDocumentUrl,
    connection?.id
  );
  await ensureContainerAtUrl(getContainerUrlForDocument(documentUrl), fetch);

  const resources = response.storageMode === "original"
    ? await saveOriginalPayloads(fetch, documentUrl, response.rawPages)
    : null;
  await appendHistory(fetch, documentUrl, {
    profile: "Custom API Response",
    resource_path: getResourcePathForDocument(webId, documentUrl),
    connection: { id: connection?.id || "", name: connection?.name || "", method: connection?.method || "GET" },
    updated_at: observedAt.toISOString(),
  }, {
    captured_at: observedAt.toISOString(), endpoint: response.endpoint,
    method: response.method, status: response.status, content_type: response.contentType,
    headers: response.headers,
    body_type: resources ? "original-files" : response.bodyType,
    body: resources ? { resources } : response.body,
    pages: response.pages || 1, truncated: false,
  });

  return { documentUrl, count: 1, observedAt };
}

export async function saveHomeAssistantEntitySnapshots(
  webId,
  fetch,
  entities = [],
  { storageDocumentUrl, dataModel } = {}
) {
  const cleanedEntities = entities.filter((entity) => entity?.entityId);
  const selectedDataModel = normalizeDataModel(dataModel);
  const documentUrl = normalizeStorageDocumentUrl(
    webId,
    storageDocumentUrl,
    selectedDataModel
  );
  await ensureContainerAtUrl(getContainerUrlForDocument(documentUrl), fetch);

  const observedAt = new Date();
  if (selectedDataModel === SOLID_SYNC_JSON_DATA_MODEL) {
    await saveHomeAssistantSolidSyncJson(
      webId,
      fetch,
      documentUrl,
      cleanedEntities,
      observedAt
    );
    return { documentUrl, count: cleanedEntities.length, observedAt };
  }

  const collectionThingUrl =
    getHomeAssistantEntityCollectionThingUrlFromDocument(documentUrl);
  let dataset;
  try {
    dataset = await getSolidDataset(documentUrl, { fetch });
    getThingAll(dataset)
      .filter((thing) => {
        const types = getUrlAll(thing, RDF_TYPE);
        return (
          thing.url === collectionThingUrl ||
          types.includes(SDM_HOME_ASSISTANT_ENTITY_TYPE) ||
          (types.includes(SOSA_OBSERVATION) &&
            Boolean(getStringNoLocale(thing, SDM_ENTITY_ID))) ||
          (types.includes(SOSA_OBSERVABLE_PROPERTY) &&
            Boolean(getStringNoLocale(thing, SDM_ENTITY_ID)))
        );
      })
      .forEach((thing) => {
        dataset = removeThing(dataset, thing);
      });
  } catch (error) {
    const status = error?.statusCode || error?.response?.status;
    if (status === 404) dataset = createSolidDataset();
    else throw error;
  }

  let collectionThing = createThing({ url: collectionThingUrl });
  collectionThing = addUrl(
    collectionThing,
    RDF_TYPE,
    SDM_HOME_ASSISTANT_ENTITY_COLLECTION_TYPE
  );
  collectionThing = setStringNoLocale(
    collectionThing,
    SDM_CONNECTION_NAME,
    "Home Assistant Entities"
  );
  collectionThing = setStringNoLocale(
    collectionThing,
    SDM_CONNECTION_DATA_MODEL,
    selectedDataModel
  );
  collectionThing = setDatetime(collectionThing, DCTERMS_MODIFIED, observedAt);
  dataset = setThing(dataset, collectionThing);

  cleanedEntities.forEach((entity) => {
    const thingUrl = getHomeAssistantEntityThingUrl(documentUrl, entity.entityId);
    if (!thingUrl) return;

    let entityThing = createThing({ url: thingUrl });
    entityThing = addUrl(
      entityThing,
      RDF_TYPE,
      selectedDataModel === "sosa-observation"
        ? SOSA_OBSERVATION
        : SDM_HOME_ASSISTANT_ENTITY_TYPE
    );
    entityThing = setStringNoLocale(entityThing, SDM_ENTITY_ID, entity.entityId);
    entityThing = setStringNoLocale(entityThing, SDM_ENTITY_DOMAIN, entity.domain || "");
    entityThing = setStringNoLocale(
      entityThing,
      SDM_ENTITY_NAME,
      entity.friendlyName || entity.entityId
    );
    entityThing = setStringNoLocale(entityThing, SDM_ENTITY_STATE, String(entity.state ?? ""));
    if (entity.unit) entityThing = setStringNoLocale(entityThing, SDM_ENTITY_UNIT, entity.unit);
    if (entity.deviceClass) {
      entityThing = setStringNoLocale(
        entityThing,
        SDM_ENTITY_DEVICE_CLASS,
        entity.deviceClass
      );
    }
    entityThing = setStringNoLocale(
      entityThing,
      SDM_ENTITY_ATTRIBUTES,
      stringifyAttributes(entity.attributes)
    );
    entityThing = setDatetime(entityThing, SDM_OBSERVED_AT, observedAt);

    if (selectedDataModel === "sosa-observation") {
      const propertyThingUrl = getHomeAssistantObservablePropertyThingUrl(
        documentUrl,
        entity.entityId
      );
      if (propertyThingUrl) {
        let propertyThing = createThing({ url: propertyThingUrl });
        propertyThing = addUrl(propertyThing, RDF_TYPE, SOSA_OBSERVABLE_PROPERTY);
        propertyThing = setStringNoLocale(propertyThing, SDM_ENTITY_ID, entity.entityId);
        propertyThing = setStringNoLocale(
          propertyThing,
          RDFS_LABEL,
          entity.friendlyName || entity.entityId
        );
        if (entity.unit) {
          propertyThing = setStringNoLocale(propertyThing, SDM_ENTITY_UNIT, entity.unit);
        }
        dataset = setThing(dataset, propertyThing);
        entityThing = setUrl(entityThing, SOSA_OBSERVED_PROPERTY, propertyThingUrl);
      }
      entityThing = setStringNoLocale(
        entityThing,
        SOSA_HAS_SIMPLE_RESULT,
        String(entity.state ?? "")
      );
      entityThing = setDatetime(entityThing, SOSA_RESULT_TIME, observedAt);
    }

    entityThing = setOptionalDatetime(entityThing, SDM_LAST_CHANGED, entity.lastChanged);
    entityThing = setOptionalDatetime(entityThing, SDM_LAST_UPDATED, entity.lastUpdated);
    dataset = setThing(dataset, entityThing);
  });

  await saveSolidDatasetAt(documentUrl, dataset, { fetch });
  return { documentUrl, count: cleanedEntities.length, observedAt };
}

const mapWithBoundedConcurrency = async (items, concurrency, action) => {
  const values = [...items];
  const results = new Array(values.length);
  let nextIndex = 0;
  const workerCount = Math.min(
    values.length,
    Math.max(1, Math.min(16, Math.floor(Number(concurrency) || 1)))
  );
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < values.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await action(values[index], index);
      }
    })
  );
  return results;
};

export async function listRegistryMembers(
  containerUrl,
  fetch,
  {
    onEntryError,
    onLimit,
    concurrency = 1,
    entryOffset = 0,
    includePage = false,
    maxEntries = Number.POSITIVE_INFINITY,
    maxMembers = Number.POSITIVE_INFINITY,
  } = {}
) {
  const safeContainer = normalizeSafeStatisticsContainerUrl(containerUrl);
  if (!safeContainer) throw new UnsafeStatisticsUrlError();
  const safeContainerUrl = safeContainer.href;
  const dataset = await getSolidDataset(safeContainerUrl, { fetch });
  const members = new Set();
  const reportEntryError = (code) => {
    if (typeof onEntryError !== "function") return;
    try {
      onEntryError({ code });
    } catch {
      // Diagnostics must never change the backward-compatible member result.
    }
  };
  const reportLimit = (code) => {
    if (typeof onLimit !== "function") return;
    try {
      // Deliberately report only a stable code. Registry URLs, entry counts and
      // member WebIDs must not escape through environmental health diagnostics.
      onLimit({ code });
    } catch {
      // Diagnostics must never change the backward-compatible member result.
    }
  };
  const normalizeLimit = (value) => {
    if (value === Number.POSITIVE_INFINITY) return value;
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed >= 0
      ? parsed
      : Number.POSITIVE_INFINITY;
  };
  const entryLimit = normalizeLimit(maxEntries);
  const memberLimit = normalizeLimit(maxMembers);
  const normalizedEntryOffset = normalizeLimit(entryOffset);
  const isSafeDirectEntry = (value) => {
    let candidate;
    try {
      candidate = new URL(String(value || ""));
    } catch {
      return false;
    }
    if (
      candidate.origin !== safeContainer.origin ||
      candidate.username ||
      candidate.password ||
      candidate.search ||
      candidate.hash ||
      !candidate.pathname.startsWith(safeContainer.pathname)
    ) {
      return false;
    }

    // Registry entries are direct children. Their established slug embeds an
    // encoded WebID (and therefore encoded `/` characters), so the generic
    // statistics URL parser is intentionally too strict here. Decode only for
    // traversal checks while keeping origin and container containment based on
    // the URL's canonical, still-encoded pathname.
    const relativePath = candidate.pathname.slice(safeContainer.pathname.length);
    if (!relativePath || relativePath.includes("/")) return false;
    let decoded = relativePath;
    for (let pass = 0; pass < 8; pass += 1) {
      let next;
      try {
        next = decodeURIComponent(decoded);
      } catch {
        return false;
      }
      if (next === decoded) break;
      decoded = next;
      if (pass === 7) return false;
    }
    if (decoded.includes("\\") || decoded.includes("\0")) return false;
    return !decoded.split("/").some((segment) => segment === "." || segment === "..");
  };
  const containedResources = new Set(getContainedResourceUrlAll(dataset));
  getThingAll(dataset, { acceptBlankNodes: true }).forEach((thing) => {
    getUrlAll(thing, LDP_CONTAINS).forEach((url) => containedResources.add(url));
  });
  const resourceUrls = [...containedResources].filter(
    (resourceUrl) => !resourceUrl.endsWith("/")
  );
  // Paged callers need a deterministic order that is independent of RDF parse
  // order. The legacy array-only API retains its established insertion order.
  const orderedResourceUrls = includePage
    ? [...resourceUrls].sort()
    : resourceUrls;
  const safeEntryOffset = Number.isFinite(normalizedEntryOffset)
    ? Math.min(normalizedEntryOffset, orderedResourceUrls.length)
    : 0;
  const pageEntryLimit =
    includePage && Number.isFinite(memberLimit)
      ? Math.min(entryLimit, memberLimit)
      : entryLimit;
  const boundedResourceUrls = Number.isFinite(pageEntryLimit)
    ? orderedResourceUrls.slice(safeEntryOffset, safeEntryOffset + pageEntryLimit)
    : orderedResourceUrls.slice(safeEntryOffset);
  if (safeEntryOffset + boundedResourceUrls.length < orderedResourceUrls.length) {
    reportLimit("registry-entry-limit-exceeded");
  }
  const discoveredMembers = await mapWithBoundedConcurrency(
    boundedResourceUrls,
    concurrency,
    async (resourceUrl) => {
      if (!isSafeDirectEntry(resourceUrl)) {
        reportEntryError("registry-entry-unsafe-reference");
        return "";
      }
      try {
        const memberDataset = await getSolidDataset(resourceUrl, { fetch });
        const memberThing =
          getThing(memberDataset, `${resourceUrl}#it`) ||
          getThingAll(memberDataset)[0];
        const memberWebId = memberThing
          ? getUrl(memberThing, "http://xmlns.com/foaf/0.1/member")
          : "";
        const canonicalMemberWebId = memberWebId
          ? canonicalizeRegistryMemberWebId(memberWebId)
          : "";
        if (!canonicalMemberWebId && memberWebId) {
          reportEntryError("registry-entry-unsafe-member");
        } else if (!canonicalMemberWebId) {
          reportEntryError("registry-entry-missing-member");
        }
        return canonicalMemberWebId;
      } catch {
        // A malformed registry entry must not make the whole registry unavailable.
        reportEntryError("registry-entry-unreadable");
        return "";
      }
    }
  );
  let memberLimitReported = false;
  for (const member of discoveredMembers.filter(Boolean)) {
    if (members.has(member)) continue;
    if (members.size >= memberLimit) {
      if (!memberLimitReported) {
        reportLimit("registry-member-limit-exceeded");
        memberLimitReported = true;
      }
      continue;
    }
    members.add(member);
  }
  const memberList = Array.from(members);
  if (!includePage) return memberList;
  const nextEntryOffset = safeEntryOffset + boundedResourceUrls.length;
  return {
    members: memberList,
    entryOffset: safeEntryOffset,
    nextEntryOffset,
    complete: nextEntryOffset >= orderedResourceUrls.length,
    entryCount: orderedResourceUrls.length,
    // Only an opaque revision crosses the helper boundary; registry entry URLs
    // never appear in scheduler diagnostics or public health.
    revision: createHash("sha256")
      .update(orderedResourceUrls.join("\n"))
      .digest("hex"),
  };
}

export function scopedParticipantFetch(webId, fetch) {
  const root = config.connectionNamespace ? getConnectionsContainerUrl(webId) : getPodRoot(webId);
  return (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url || String(input);
    if (!isStatisticsUrlWithinBase(url, root, { allowBase: true }))
      throw new Error("Synchronization cannot access another Pod.");
    return fetch(input, { ...init, redirect: "error" });
  };
}
