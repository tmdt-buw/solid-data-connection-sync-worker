import {
  createContainerAt,
  getContainedResourceUrlAll,
  getSolidDataset,
  getThingAll,
  getUrlAll,
} from "@inrupt/solid-client";
import {
  isStatisticsUrlWithinBase,
  normalizeSafeStatisticsContainerUrl,
  UnsafeStatisticsUrlError,
} from "./statisticsUrlSafety.js";

const statusOf = (error) =>
  error?.statusCode || error?.response?.status || error?.status || 0;
const LDP_CONTAINS = "http://www.w3.org/ns/ldp#contains";

const normalizeContainerUrl = (value) => `${String(value).replace(/\/+$/, "")}/`;

export const statisticsUrls = (baseUrl) => {
  const base = normalizeContainerUrl(baseUrl);
  return {
    base,
    activity: `${base}activity/`,
    events: `${base}events/`,
    downloads: `${base}events/downloads/`,
    snapshots: `${base}snapshots/`,
    months: `${base}snapshots/months/`,
    current: `${base}snapshots/current.json`,
    state: `${base}state/`,
    aggregationState: `${base}state/aggregation.json`,
  };
};

export async function ensureContainer(containerUrl, fetch) {
  const url = normalizeContainerUrl(containerUrl);
  try {
    await getSolidDataset(url, { fetch });
    return;
  } catch (error) {
    if (statusOf(error) !== 404) throw error;
  }
  try {
    await createContainerAt(url, { fetch });
  } catch (error) {
    if (![409, 412].includes(statusOf(error))) throw error;
  }
}

export async function ensureStatisticsContainers(
  baseUrl,
  fetch,
  { includeLegacyDownloads = true } = {}
) {
  const urls = statisticsUrls(baseUrl);
  const containers = [
    urls.base,
    urls.activity,
    urls.events,
    urls.snapshots,
    urls.months,
    urls.state,
  ];
  if (includeLegacyDownloads) containers.splice(3, 0, urls.downloads);
  for (const url of containers) {
    await ensureContainer(url, fetch);
  }
  return urls;
}

export function eventSourceContainerChain(baseUrl, sourceUrl) {
  const base = normalizeSafeStatisticsContainerUrl(baseUrl);
  const source = normalizeSafeStatisticsContainerUrl(sourceUrl);
  if (!base || !source) throw new UnsafeStatisticsUrlError();
  if (!isStatisticsUrlWithinBase(source.href, base.href)) {
    throw new UnsafeStatisticsUrlError();
  }
  const relative = source.pathname.slice(base.pathname.length);
  const segments = relative.split("/").filter(Boolean);
  const chain = [];
  let pathname = base.pathname;
  segments.forEach((segment) => {
    pathname = `${pathname}${segment}/`;
    const url = new URL(base.href);
    url.pathname = pathname;
    chain.push(url.href);
  });
  return chain;
}

export function deriveSurveyEventSources(sources = []) {
  return (sources || []).flatMap((source) => {
    if (source?.legacy) return [];
    const downloadsUrl = normalizeSafeStatisticsContainerUrl(source?.url);
    const id = String(source?.id || "").trim();
    const expectedSuffix = `/events/catalog-instances/${encodeURIComponent(
      id
    )}/downloads/`;
    if (
      !id ||
      !downloadsUrl ||
      !downloadsUrl.pathname.endsWith(expectedSuffix)
    ) {
      throw new UnsafeStatisticsUrlError();
    }
    const surveyUrl = new URL("../survey-responses/", downloadsUrl.href);
    return [{
      ...source,
      url: surveyUrl.href,
      appendEnabled: true,
      optionalMissing: false,
    }];
  });
}

export async function ensureEventSourceContainers(baseUrl, sources, fetch) {
  const ensured = new Set();
  for (const source of sources || []) {
    for (const containerUrl of eventSourceContainerChain(baseUrl, source?.url)) {
      if (ensured.has(containerUrl)) continue;
      await ensureContainer(containerUrl, fetch);
      ensured.add(containerUrl);
    }
  }
}

export async function listContainerResources(
  containerUrl,
  fetch,
  { onUnsafeResource, missingAsEmpty = true } = {}
) {
  const safeContainer = normalizeSafeStatisticsContainerUrl(containerUrl);
  if (!safeContainer) throw new UnsafeStatisticsUrlError();
  const safeContainerUrl = safeContainer.href;
  try {
    const dataset = await getSolidDataset(safeContainerUrl, { fetch });
    const resources = [];
    const containedResources = new Set(getContainedResourceUrlAll(dataset));
    getThingAll(dataset, { acceptBlankNodes: true }).forEach((thing) => {
      getUrlAll(thing, LDP_CONTAINS).forEach((url) => containedResources.add(url));
    });
    for (const url of containedResources) {
      if (url.endsWith("/")) continue;
      if (!isStatisticsUrlWithinBase(url, safeContainerUrl)) {
        try {
          onUnsafeResource?.({ code: "container-unsafe-reference" });
        } catch {
          // Diagnostics never change the safe result set.
        }
        continue;
      }
      resources.push(url);
    }
    return resources;
  } catch (error) {
    if (statusOf(error) === 404 && missingAsEmpty) return [];
    throw error;
  }
}

export async function readJson(url, fetch, fallback = null) {
  const response = await fetch(url, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (response.status === 404) return fallback;
  if (!response.ok) throw new Error(`JSON resource could not be read (${response.status}).`);
  const text = await response.text();
  if (!text.trim()) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("JSON resource is malformed.");
  }
}

export async function putJsonAtomic(url, fetch, value, maxAttempts = 3) {
  const body = JSON.stringify(value, null, 2);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const current = await fetch(url, { method: "HEAD" });
    if (current.status !== 404 && !current.ok) {
      throw new Error(`JSON resource metadata could not be read (${current.status}).`);
    }
    const headers = { "Content-Type": "application/json" };
    const etag = current.headers.get("etag");
    if (current.status === 404) headers["If-None-Match"] = "*";
    else if (etag) headers["If-Match"] = etag;
    const response = await fetch(url, { method: "PUT", headers, body });
    if (response.ok) return;
    if (response.status === 412 && attempt < maxAttempts) continue;
    throw new Error(`JSON resource could not be saved (${response.status}).`);
  }
}

const iri = (value) => {
  const url = new URL(String(value || ""));
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error("ACL IRI must be HTTP(S).");
  return `<${url.href.replace(/>/g, "%3E")}>`;
};

const authorization = ({ id, agent, agentClass, target, modes, defaults = false }) => [
  `<#${id}> a acl:Authorization ;`,
  agent ? `  acl:agent ${iri(agent)} ;` : `  acl:agentClass ${agentClass} ;`,
  `  acl:accessTo ${iri(target)} ;`,
  ...(defaults ? [`  acl:default ${iri(target)} ;`] : []),
  `  acl:mode ${modes.map((mode) => `acl:${mode}`).join(", ")} .`,
  "",
].join("\n");

function containerAcl({
  target,
  workerWebId,
  workerModes = ["Read", "Append", "Write", "Control"],
  workerDefaults = true,
  admins = [],
  adminModes = [],
  append = false,
}) {
  let turtle = "@prefix acl: <http://www.w3.org/ns/auth/acl#> .\n\n";
  turtle += authorization({
    id: "worker",
    agent: workerWebId,
    target,
    defaults: workerDefaults,
    modes: workerModes,
  });
  if (append) {
    turtle += authorization({
      id: "authenticatedAppend",
      agentClass: "acl:AuthenticatedAgent",
      target,
      modes: ["Append"],
    });
  }
  if (adminModes.length) {
    admins.forEach((admin, index) => {
      turtle += authorization({
        id: `admin${index + 1}`,
        agent: admin,
        target,
        defaults: true,
        modes: adminModes,
      });
    });
  }
  return turtle;
}

async function putAcl(containerUrl, fetch, turtle) {
  const aclUrl = `${normalizeContainerUrl(containerUrl)}.acl`;
  const response = await fetch(aclUrl, {
    method: "PUT",
    headers: { "Content-Type": "text/turtle" },
    body: turtle,
  });
  if (!response.ok) throw new Error(`ACL could not be saved (${response.status}).`);
}

export async function reconcileStatisticsAcl(
  baseUrl,
  fetch,
  workerWebId,
  admins,
  { includeLegacyDownloads = true } = {}
) {
  if (!workerWebId) throw new Error("Worker WebID is required for statistics ACLs.");
  const urls = statisticsUrls(baseUrl);
  const validAdmins = Array.from(new Set(admins || [])).filter((value) => {
    try {
      iri(value);
      return true;
    } catch {
      return false;
    }
  });
  await putAcl(
    urls.base,
    fetch,
    containerAcl({ target: urls.base, workerWebId })
  );
  await putAcl(
    urls.activity,
    fetch,
    containerAcl({
      target: urls.activity,
      workerWebId,
      workerModes: ["Read", "Control"],
      workerDefaults: false,
      admins: validAdmins,
      adminModes: ["Read", "Append", "Write", "Control"],
    })
  );
  await putAcl(
    urls.events,
    fetch,
    containerAcl({ target: urls.events, workerWebId })
  );
  if (includeLegacyDownloads) {
    await putAcl(
      urls.downloads,
      fetch,
      containerAcl({
        target: urls.downloads,
        workerWebId,
        append: true,
      })
    );
  } else {
    const legacyContainer = await fetch(urls.downloads, { method: "HEAD" });
    if (legacyContainer.ok) {
      await putAcl(
        urls.downloads,
        fetch,
        containerAcl({ target: urls.downloads, workerWebId })
      );
    } else if (legacyContainer.status !== 404) {
      throw new Error(
        `Legacy event container metadata could not be read (${legacyContainer.status}).`
      );
    }
  }
  await putAcl(
    urls.snapshots,
    fetch,
    containerAcl({
      target: urls.snapshots,
      workerWebId,
      admins: validAdmins,
      adminModes: ["Read"],
    })
  );
  await putAcl(
    urls.months,
    fetch,
    containerAcl({
      target: urls.months,
      workerWebId,
      admins: validAdmins,
      adminModes: ["Read"],
    })
  );
  await putAcl(
    urls.state,
    fetch,
    containerAcl({ target: urls.state, workerWebId })
  );
}

export async function reconcileEventSourceAcl(sources, fetch, workerWebId) {
  if (!workerWebId) throw new Error("Worker WebID is required for statistics ACLs.");
  const reconciled = new Set();
  for (const source of sources || []) {
    const target = normalizeSafeStatisticsContainerUrl(source?.url)?.href;
    if (!target || reconciled.has(target)) continue;
    await putAcl(
      target,
      fetch,
      containerAcl({ target, workerWebId, append: true })
    );
    reconciled.add(target);
  }
}

export async function deleteResource(url, fetch) {
  const response = await fetch(url, { method: "DELETE" });
  if (!response.ok && response.status !== 404) {
    throw new Error(`Resource could not be deleted (${response.status}).`);
  }
}
