import {
  getContainedResourceUrlAll,
  getDatetime,
  getLiteralAll,
  getSolidDataset,
  getStringNoLocale,
  getTermAll,
  getThing,
  getThingAll,
  getUrl,
  getUrlAll,
} from "@inrupt/solid-client";
import { getPodRoot } from "./solidConnections.js";
import {
  isStatisticsUrlWithinBase,
  normalizeSafeStatisticsContainerUrl,
  parseSafeStatisticsHttpUrl,
  requireSafeStatisticsHttpUrl,
  UnsafeStatisticsUrlError,
} from "./statisticsUrlSafety.js";
import {
  SURVEY_QUESTIONS,
  SURVEY_SURFACES,
  SURVEY_VERSION,
} from "./statisticsModel.js";

const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";
const PIM_STORAGE = "http://www.w3.org/ns/pim/space#storage";
const LDP_CONTAINS = "http://www.w3.org/ns/ldp#contains";
const SDP_CATALOG = "http://purl.org/sdp/terms#catalog";
const LEGACY_SDP_CATALOG = "https://w3id.org/solid-dcat-profile#catalog";
const DCAT = "http://www.w3.org/ns/dcat#";
const DCTERMS = "http://purl.org/dc/terms/";
const STATISTICS = "https://w3id.org/solid-dataspace-manager/statistics#";
const SDM = "https://w3id.org/solid-dataspace-manager#";

const statusOf = (error) =>
  error?.statusCode || error?.response?.status || error?.status || 0;

const documentUrl = (url) => String(url || "").split("#", 1)[0];

const firstThingByType = (dataset, types) =>
  getThingAll(dataset, { acceptBlankNodes: true }).find((thing) =>
    getUrlAll(thing, RDF_TYPE).some((type) => types.includes(type))
  ) || null;

const resolveThing = (dataset, resourceUrl, types) =>
  getThing(dataset, resourceUrl) ||
  getThing(dataset, `${documentUrl(resourceUrl)}#it`) ||
  firstThingByType(dataset, types) ||
  getThingAll(dataset, { acceptBlankNodes: true })[0] ||
  null;

const literalValues = (thing, predicate) => {
  if (!thing) return [];
  try {
    return getLiteralAll(thing, predicate)
      .map((literal) => String(literal?.value ?? literal ?? "").trim())
      .filter(Boolean);
  } catch {
    return [];
  }
};

const valuePresent = (thing, predicate) => {
  if (!thing) return false;
  return getTermAll(thing, predicate).some((term) => {
    if (term?.termType === "Literal") return Boolean(String(term.value || "").trim());
    return Boolean(String(term?.value || "").trim());
  });
};

const firstValue = (thing, predicate) =>
  getStringNoLocale(thing, predicate) ||
  literalValues(thing, predicate)[0] ||
  getUrl(thing, predicate) ||
  "";

const dateValue = (thing, predicates) => {
  for (const predicate of predicates) {
    const date = getDatetime(thing, predicate);
    if (date && !Number.isNaN(date.getTime())) return date;
    const raw = firstValue(thing, predicate);
    if (raw) {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
  }
  return null;
};

export async function discoverMemberResources(
  webId,
  fetch,
  activityResourcePath = "statistics/activity/activity.ttl"
) {
  const safeWebId = parseSafeStatisticsHttpUrl(webId);
  if (!safeWebId || safeWebId.search) throw new UnsafeStatisticsUrlError();
  const profileDocUrl = documentUrl(webId);
  requireSafeStatisticsHttpUrl(profileDocUrl);
  const profile = await getSolidDataset(profileDocUrl, { fetch });
  const profileThing = getThing(profile, webId) || getThingAll(profile)[0] || null;
  const storage = profileThing ? getUrl(profileThing, PIM_STORAGE) : "";
  const storageUrl = normalizeSafeStatisticsContainerUrl(storage || getPodRoot(webId));
  if (!storageUrl) throw new UnsafeStatisticsUrlError();
  const podRoot = storageUrl.href;
  const catalogResourceUrl =
    (profileThing &&
      (getUrl(profileThing, SDP_CATALOG) || getUrl(profileThing, LEGACY_SDP_CATALOG) || getUrl(profileThing, `${DCAT}catalog`))) ||
    `${podRoot}catalog/cat.ttl#it`;
  const activityUrl = new URL(activityResourcePath, podRoot);
  const storageBaseUrl = new URL(podRoot);
  if (
    activityUrl.origin !== storageBaseUrl.origin ||
    !activityUrl.pathname.startsWith(storageBaseUrl.pathname)
  ) {
    throw new Error("Activity resource path must stay inside the member storage.");
  }
  return {
    podRoot,
    catalogResourceUrl,
    activityUrl: activityUrl.href,
  };
}

export async function loadActivity(activityUrl, fetch) {
  let dataset;
  try {
    dataset = await getSolidDataset(activityUrl, { fetch });
  } catch (error) {
    if (statusOf(error) === 404) return { lastSeen: null, activeMonth: "" };
    throw error;
  }
  const thing =
    firstThingByType(dataset, [`${STATISTICS}UsageActivity`, `${SDM}UsageActivity`]) ||
    getThing(dataset, `${activityUrl}#it`) ||
    getThingAll(dataset)[0] ||
    null;
  if (!thing) return { lastSeen: null, activeMonth: "" };
  const lastSeen = dateValue(thing, [
    `${STATISTICS}lastActiveAt`,
    `${SDM}lastActiveAt`,
  ]);
  const activeMonth =
    firstValue(thing, `${STATISTICS}activeMonth`) ||
    firstValue(thing, `${SDM}activeMonth`) ||
    "";
  return {
    lastSeen: lastSeen ? lastSeen.toISOString() : null,
    activeMonth: String(activeMonth).trim(),
  };
}

async function containedTurtleResources(containerUrl, fetch) {
  const safeContainer = normalizeSafeStatisticsContainerUrl(containerUrl);
  if (!safeContainer) throw new UnsafeStatisticsUrlError();
  const safeContainerUrl = safeContainer.href;
  try {
    const dataset = await getSolidDataset(safeContainerUrl, { fetch });
    const resources = [];
    let invalidCount = 0;
    const containedResources = new Set(getContainedResourceUrlAll(dataset));
    getThingAll(dataset, { acceptBlankNodes: true }).forEach((thing) => {
      getUrlAll(thing, LDP_CONTAINS).forEach((url) => containedResources.add(url));
    });
    for (const url of containedResources) {
      if (url.endsWith("/") || !documentUrl(url).toLowerCase().endsWith(".ttl")) {
        continue;
      }
      if (!isStatisticsUrlWithinBase(url, safeContainerUrl)) {
        invalidCount += 1;
        continue;
      }
      resources.push(url);
    }
    return { resources, invalidCount };
  } catch (error) {
    if (statusOf(error) === 404) return { resources: [], invalidCount: 0 };
    throw error;
  }
}

function distributionFields(dataset, datasetThing) {
  let distributionUrl = false;
  let mediaType = false;
  let semanticModel = false;
  for (const term of getTermAll(datasetThing, `${DCAT}distribution`)) {
    const distributionRef =
      term.termType === "BlankNode" ? `_:${term.value}` : String(term.value || "");
    if (!distributionRef) continue;
    const distribution = getThing(dataset, distributionRef);
    if (!distribution) continue;
    distributionUrl ||=
      valuePresent(distribution, `${DCAT}downloadURL`) ||
      valuePresent(distribution, `${DCAT}accessURL`);
    semanticModel ||= valuePresent(distribution, `${DCTERMS}conformsTo`);
    mediaType ||=
      valuePresent(distribution, `${DCAT}mediaType`) ||
      valuePresent(distribution, `${DCTERMS}format`);
  }
  return { distributionUrl, mediaType, semanticModel };
}

export function analyzeCatalogDataset(dataset, resourceUrl) {
  const thing = resolveThing(dataset, resourceUrl, [
    `${DCAT}Dataset`,
    `${DCAT}DatasetSeries`,
  ]);
  if (!thing) return null;
  const types = getUrlAll(thing, RDF_TYPE);
  const isSeries =
    types.includes(`${DCAT}DatasetSeries`) ||
    valuePresent(thing, `${DCAT}seriesMember`);
  const distributions = distributionFields(dataset, thing);
  return {
    key: thing.url || resourceUrl,
    kind: isSeries ? "series" : "dataset",
    semanticModel:
      distributions.semanticModel ||
      valuePresent(thing, `${DCTERMS}conformsTo`) ||
      valuePresent(thing, `${DCAT}conformsTo`),
    fields: {
      identifier: valuePresent(thing, `${DCTERMS}identifier`),
      title: valuePresent(thing, `${DCTERMS}title`),
      description: valuePresent(thing, `${DCTERMS}description`),
      issued: valuePresent(thing, `${DCTERMS}issued`),
      modified: valuePresent(thing, `${DCTERMS}modified`),
      publisher: valuePresent(thing, `${DCTERMS}publisher`),
      creator: valuePresent(thing, `${DCTERMS}creator`),
      contactPoint: valuePresent(thing, `${DCAT}contactPoint`),
      accessRights: valuePresent(thing, `${DCTERMS}accessRights`),
      theme: valuePresent(thing, `${DCAT}theme`),
      distributionUrl: distributions.distributionUrl,
      mediaType: distributions.mediaType,
      seriesMember: valuePresent(thing, `${DCAT}seriesMember`),
    },
  };
}

export async function loadCatalogItems(catalogResourceUrl, podRoot, fetch) {
  const errors = [];
  const unsafeReference = () =>
    errors.push({
      source: "catalog-reference",
      error: new UnsafeStatisticsUrlError(),
    });
  const safePodRoot = normalizeSafeStatisticsContainerUrl(podRoot);
  if (!safePodRoot || !isStatisticsUrlWithinBase(catalogResourceUrl, safePodRoot.href)) {
    unsafeReference();
    return { items: [], errors };
  }
  const catalogDocUrl = documentUrl(catalogResourceUrl);
  let catalogDataset = null;
  try {
    catalogDataset = await getSolidDataset(catalogDocUrl, { fetch });
  } catch (error) {
    if (statusOf(error) !== 404) throw error;
  }
  const catalogThing = catalogDataset
    ? resolveThing(catalogDataset, catalogResourceUrl, [`${DCAT}Catalog`])
    : null;
  const refs = new Set();
  if (catalogThing) {
    [
      ...getUrlAll(catalogThing, `${DCAT}dataset`),
      ...getUrlAll(catalogThing, `${DCAT}datasetSeries`),
      ...getUrlAll(catalogThing, `${DCAT}record`),
    ].forEach((url) => {
      if (isStatisticsUrlWithinBase(url, safePodRoot.href)) refs.add(url);
      else unsafeReference();
    });
  }
  const catalogBase = `${safePodRoot.href}catalog/`;
  for (const containerUrl of [`${catalogBase}ds/`, `${catalogBase}series/`]) {
    try {
      const { resources, invalidCount } = await containedTurtleResources(
        containerUrl,
        fetch
      );
      resources.forEach((url) => refs.add(`${documentUrl(url)}#it`));
      for (let index = 0; index < invalidCount; index += 1) unsafeReference();
    } catch (error) {
      errors.push({ source: "catalog-container", error });
    }
  }
  const items = [];
  let visited = 0;
  for (const resourceUrl of refs) {
    if (++visited > 1000) {
      errors.push({ source: "catalog-reference", error: new Error("Catalog metadata limit reached.") });
      break;
    }
    if (!isStatisticsUrlWithinBase(resourceUrl, safePodRoot.href)) {
      unsafeReference();
      continue;
    }
    try {
      const dataset = await getSolidDataset(documentUrl(resourceUrl), { fetch });
      const resource = getThing(dataset, resourceUrl);
      if (resource && getUrlAll(resource, RDF_TYPE).includes(`${DCAT}CatalogRecord`)) {
        getUrlAll(resource, "http://xmlns.com/foaf/0.1/primaryTopic").forEach((url) => {
          if (isStatisticsUrlWithinBase(url, safePodRoot.href)) refs.add(url);
          else unsafeReference();
        });
        continue;
      }
      const item = analyzeCatalogDataset(dataset, resourceUrl);
      if (item && !items.some((existing) => existing.key === item.key)) items.push(item);
    } catch (error) {
      errors.push({ source: documentUrl(resourceUrl), error });
    }
  }
  return { items, errors };
}

export async function loadCatalogEvent(resourceDocumentUrl, fetch) {
  const dataset = await getSolidDataset(resourceDocumentUrl, { fetch });
  const thing =
    firstThingByType(dataset, [`${STATISTICS}CatalogEvent`]) ||
    getThing(dataset, `${resourceDocumentUrl}#it`) ||
    getThingAll(dataset)[0] ||
    null;
  if (!thing) throw new Error("Catalog event has no RDF subject.");
  const eventId = firstValue(thing, `${STATISTICS}eventId`).trim();
  const eventType = firstValue(thing, `${STATISTICS}eventType`).trim();
  const datasetUrl = firstValue(thing, `${STATISTICS}datasetUrl`).trim();
  const datasetTitle = firstValue(thing, `${STATISTICS}datasetTitle`).trim();
  const registryContext = firstValue(thing, `${STATISTICS}registryContext`).trim();
  const occurredAt = dateValue(thing, [`${STATISTICS}occurredAt`]);
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      eventId
    )
  ) {
    throw new Error("Catalog eventId is not a UUID.");
  }
  if (!occurredAt) throw new Error("Catalog occurredAt is invalid.");
  if (datasetTitle.length > 500 || registryContext.length > 1000) {
    throw new Error("Catalog event text is too long.");
  }
  let canonicalDatasetUrl;
  try {
    canonicalDatasetUrl = new URL(datasetUrl);
    if (
      !['http:', 'https:'].includes(canonicalDatasetUrl.protocol) ||
      canonicalDatasetUrl.username ||
      canonicalDatasetUrl.password ||
      canonicalDatasetUrl.search
    ) {
      throw new Error();
    }
  } catch {
    throw new Error("Catalog datasetUrl is invalid.");
  }
  if (canonicalDatasetUrl.href.length > 2000) {
    throw new Error("Catalog event URL is too long.");
  }
  return {
    eventId: eventId.toLowerCase(),
    eventType,
    datasetUrl: canonicalDatasetUrl.href,
    datasetTitle,
    registryContext,
    occurredAt: occurredAt.toISOString(),
    resourceDocumentUrl,
  };
}

export async function loadCatalogSurveyEvent(resourceDocumentUrl, fetch) {
  const dataset = await getSolidDataset(resourceDocumentUrl, { fetch });
  const thing =
    firstThingByType(dataset, [`${STATISTICS}CatalogSurveyResponse`]) ||
    getThing(dataset, `${resourceDocumentUrl}#it`) ||
    getThingAll(dataset)[0] ||
    null;
  if (!thing) throw new Error("Catalog survey event has no RDF subject.");

  const eventId = firstValue(thing, `${STATISTICS}eventId`).trim();
  const surveyVersion = firstValue(
    thing,
    `${STATISTICS}surveyVersion`
  ).trim();
  const question = firstValue(thing, `${STATISTICS}questionId`).trim();
  const rawRating = firstValue(thing, `${STATISTICS}rating`).trim();
  const catalogSurface = firstValue(
    thing,
    `${STATISTICS}catalogSurface`
  ).trim();
  const occurredAt = dateValue(thing, [`${STATISTICS}occurredAt`]);

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      eventId
    )
  ) {
    throw new Error("Catalog survey eventId is not a UUID.");
  }
  if (surveyVersion !== SURVEY_VERSION) {
    throw new Error("Catalog survey version is not supported.");
  }
  if (!SURVEY_QUESTIONS.includes(question)) {
    throw new Error("Catalog survey questionId is not supported.");
  }
  if (!/^[1-5]$/.test(rawRating)) {
    throw new Error("Catalog survey rating must be an integer from 1 to 5.");
  }
  if (!SURVEY_SURFACES.includes(catalogSurface)) {
    throw new Error("Catalog survey surface is not supported.");
  }
  if (!occurredAt) throw new Error("Catalog survey occurredAt is invalid.");

  return {
    eventId: eventId.toLowerCase(),
    surveyVersion,
    question,
    rating: Number(rawRating),
    catalogSurface,
    occurredAt: occurredAt.toISOString(),
    resourceDocumentUrl,
  };
}
