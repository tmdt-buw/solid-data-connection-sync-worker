import {
  getSolidDataset,
  getThing,
  getUrl,
} from "@inrupt/solid-client";
import { parseSafeStatisticsHttpUrl } from "./statisticsUrlSafety.js";

const LDP_INBOX = "http://www.w3.org/ns/ldp#inbox";
const SDM_NS = "https://w3id.org/solid-dataspace-manager#";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class InvalidEnvironmentalMarkerError extends Error {
  constructor(code = "invalid-marker") {
    super("Environmental scenario marker is invalid.");
    this.name = "InvalidEnvironmentalMarkerError";
    this.code = code;
  }
}

const markerInvalid = (code) => {
  throw new InvalidEnvironmentalMarkerError(code);
};

export function normalizeEnvironmentalResourceUrl(value, { allowHash = false } = {}) {
  const url = parseSafeStatisticsHttpUrl(value);
  if (!url || url.search || (!allowHash && url.hash)) return "";
  return url.href;
}

export function normalizeEnvironmentalContainerUrl(value) {
  const normalized = normalizeEnvironmentalResourceUrl(value);
  if (!normalized) return "";
  const url = new URL(normalized);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url.href;
}

export function isEnvironmentalUrlWithinPrefix(value, prefix) {
  const candidate = normalizeEnvironmentalResourceUrl(value);
  const normalizedPrefix = normalizeEnvironmentalContainerUrl(prefix);
  if (!candidate || !normalizedPrefix) return false;
  const candidateUrl = new URL(candidate);
  const prefixUrl = new URL(normalizedPrefix);
  return (
    candidateUrl.origin === prefixUrl.origin &&
    candidateUrl.pathname.startsWith(prefixUrl.pathname)
  );
}

const parsePublishedAt = (marker) => {
  const value = marker.publishedAt || marker.occurredAt;
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
    markerInvalid("invalid-published-at");
  }
  return new Date(value).toISOString();
};

export function parseEnvironmentalMarker(
  text,
  { dataUrlPrefix, maxBytes = 32_768 } = {}
) {
  if (
    typeof text !== "string" ||
    Buffer.byteLength(text, "utf8") > maxBytes
  ) {
    markerInvalid("invalid-marker-size");
  }
  let marker;
  try {
    marker = JSON.parse(text);
  } catch {
    markerInvalid("invalid-marker-json");
  }
  if (
    !marker ||
    marker.schemaVersion !== 1 ||
    marker.source !== "solid-tours" ||
    !new Set(["published", "reset"]).has(marker.status) ||
    !UUID_PATTERN.test(String(marker.scenarioRunId || ""))
  ) {
    markerInvalid("invalid-marker-contract");
  }

  if (marker.donationMode !== undefined && marker.donationMode !== "continuous") {
    markerInvalid("invalid-donation-mode");
  }
  const scenarioRunId = marker.scenarioRunId.toLowerCase();
  const publishedAt = parsePublishedAt(marker);
  if (marker.status === "reset") {
    return {
      status: "reset",
      scenarioRunId,
      publishedAt,
    };
  }

  const datasetIdentifier = String(
    marker.datasetIdentifier || `solid-tours-activity-${scenarioRunId}`
  ).trim();
  if (datasetIdentifier !== `solid-tours-activity-${scenarioRunId}`) {
    markerInvalid("invalid-dataset-identifier");
  }
  const distributionUrl = normalizeEnvironmentalResourceUrl(
    marker.distributionUrl
  );
  const expectedDistributionUrl = `${normalizeEnvironmentalContainerUrl(
    dataUrlPrefix
  )}${scenarioRunId}/activity.geojson`;
  if (
    !distributionUrl ||
    !isEnvironmentalUrlWithinPrefix(distributionUrl, dataUrlPrefix) ||
    distributionUrl !== expectedDistributionUrl
  ) {
    markerInvalid("invalid-distribution-url");
  }

  if (typeof marker.catalogDatasetUrl !== "string" || !marker.catalogDatasetUrl.trim()) {
    markerInvalid("missing-catalog-dataset-url");
  }
  const catalogDatasetUrl = normalizeEnvironmentalResourceUrl(
    marker.catalogDatasetUrl,
    { allowHash: true }
  );
  if (!catalogDatasetUrl) markerInvalid("invalid-catalog-dataset-url");

  return {
    status: "published",
    scenarioRunId,
    publishedAt,
    datasetIdentifier,
    catalogDatasetUrl,
    distributionUrl,
    donationMode: marker.donationMode || "snapshot",
  };
}

export async function readResponseTextLimited(response, maxBytes) {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error("Environmental scenario response is too large.");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw new Error("Environmental scenario response is too large.");
  }
  return new TextDecoder().decode(bytes);
}

export async function resolveEnvironmentalOwnerInbox(ownerWebId, solidFetch) {
  const normalizedOwner = normalizeEnvironmentalResourceUrl(ownerWebId, {
    allowHash: true,
  });
  if (!normalizedOwner) throw new Error("Environmental scenario owner is invalid.");

  const profileDataset = await getSolidDataset(normalizedOwner, {
    fetch: solidFetch,
  });
  const profile = getThing(profileDataset, normalizedOwner);
  const inbox = profile ? getUrl(profile, LDP_INBOX) : "";
  const normalizedInbox = normalizeEnvironmentalContainerUrl(inbox);
  if (
    !normalizedInbox ||
    new URL(normalizedInbox).origin !== new URL(normalizedOwner).origin
  ) {
    throw new Error("Environmental scenario owner inbox is invalid.");
  }
  return normalizedInbox;
}

const escapeTurtleLiteral = (value = "") =>
  String(value)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, "\\n");

export function buildEnvironmentalAccessRequest({
  marker,
  requestId,
  workerWebId,
  createdAt,
  dataspaceIds = [],
  minDonorsPerRoute = 1,
  publicationScope = "dataspace",
  donationMode = "snapshot",
}) {
  if (!["dataspace", "shared"].includes(publicationScope)) {
    throw new Error("Unsupported environmental publication scope.");
  }
  if (!["snapshot", "continuous"].includes(donationMode)) {
    throw new Error("Unsupported environmental donation mode.");
  }
  const contributorMinimum = Math.max(
    1,
    Math.floor(Number(minDonorsPerRoute) || 1)
  );
  const lines = [
    `@prefix sdm: <${SDM_NS}>.`,
    "@prefix dct: <http://purl.org/dc/terms/>.",
    "@prefix as: <https://www.w3.org/ns/activitystreams#>.",
    "@prefix acl: <http://www.w3.org/ns/auth/acl#>.",
    "@prefix xsd: <http://www.w3.org/2001/XMLSchema#>.",
    "",
    "<> a sdm:AccessRequest, as:Offer;",
    `  dct:created "${escapeTurtleLiteral(createdAt)}"^^xsd:dateTime;`,
    '  sdm:status "pending";',
    `  sdm:requesterWebId <${workerWebId}>;`,
    '  sdm:requesterName "Environmental Monitoring";',
    '  sdm:applicationId "environmental-monitoring";',
    '  sdm:applicationName "Environmental Monitoring";',
    `  sdm:scenarioRunId "${escapeTurtleLiteral(marker.scenarioRunId)}";`,
    `  sdm:requestId "${escapeTurtleLiteral(requestId)}";`,
    "  sdm:requestedMode acl:Read;",
    `  sdm:purpose "${publicationScope === "shared" ? "completed-route-shared-public-display" : "completed-route-public-display"}${donationMode === "continuous" ? "-continuous" : ""}";`,
    `  sdm:publicationScope "${publicationScope}";`,
    `  sdm:donationMode "${donationMode}";`,
    '  sdm:dataCategory "route-and-derived-activity-summary";',
    '  sdm:outputVisibility "public";',
    `  sdm:datasetIdentifier "${escapeTurtleLiteral(
      marker.datasetIdentifier
    )}";`,
    '  sdm:datasetTitle "Completed City Tours activities";',
    `  dct:title "Completed City Tours activities";`,
    `  sdm:datasetAccessUrl <${marker.distributionUrl}>;`,
  ];
  for (const dataspaceId of [...new Set(dataspaceIds)]
    .map((value) => String(value || "").trim())
    .filter(Boolean)
    .sort()) {
    lines.push(`  sdm:dataspaceId "${escapeTurtleLiteral(dataspaceId)}";`);
  }
  lines.push(`  sdm:catalogDatasetUrl <${marker.catalogDatasetUrl}>;`);
  lines.push(`  sdm:catalogUrl <${marker.catalogDatasetUrl}>;`);
  const visibilityMessage = contributorMinimum === 1
    ? "A route and its walking or cycling statistics can become publicly visible after one WebID approves access. Direct identifiers are omitted, but the route geometry and derived statistics may describe a single person's contribution."
    : `A route becomes publicly visible after matching contributions from at least ${contributorMinimum} different WebIDs have been approved. Walking or cycling statistics appear when that activity type independently reaches the same minimum. Direct identifiers are omitted from the public response.`;
  lines.push(
    `  sdm:message "Environmental Monitoring would like to access your donated data. With your consent, Environmental Monitoring may read your donated routes and calculated activity values and display them publicly. Your source data in your Pod remains protected. ${donationMode === "continuous" ? "This includes all activities completed in City Tours in the future until you revoke the donation. " : ""}${escapeTurtleLiteral(visibilityMessage)}";`
  );
  lines.push("  .");
  return lines.join("\n");
}

export function environmentalRequestSlug(scenarioRunId) {
  return `access-request-environmental-${scenarioRunId}`;
}
