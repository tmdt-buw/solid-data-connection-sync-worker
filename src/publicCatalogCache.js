import { getContainedResourceUrlAll, getSolidDataset, getThing, getThingAll, getUrl, getUrlAll } from "@inrupt/solid-client";
import { discoverMemberResources } from "./statisticsSources.js";
import { isStatisticsUrlWithinBase, normalizeSafeStatisticsContainerUrl, parseSafeStatisticsHttpUrl } from "./statisticsUrlSafety.js";
import { documentResponse } from "./publicCacheFetch.js";

const DCAT = "http://www.w3.org/ns/dcat#";
const FOAF_MEMBER = "http://xmlns.com/foaf/0.1/member";
const documentUrl = (url) => String(url).split("#", 1)[0];

export async function mapLimited(values, concurrency, action) {
  let cursor = 0;
  const output = new Array(values.length);
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (cursor < values.length) {
      const index = cursor++;
      output[index] = await action(values[index], index);
    }
  }));
  return output;
}

// The crawler follows only registry -> public WebID -> catalog -> dataset
// metadata. It NEVER follows downloadURL/accessURL, ACLs, or tour data files.
// Inrupt's fetch injection preserves RDF bases while keeping reads anonymous:
// https://docs.inrupt.com/sdk/javascript-sdk/read-and-write-rdf-data
export async function loadPublicCatalog(registry, readDocument, { signal,
  maxEntries = 256, maxDocuments = 2048, maxBytes = 32 * 1024 * 1024 } = {}) {
  const container = normalizeSafeStatisticsContainerUrl(registry.url);
  if (!container) throw new Error("Invalid public registry.");
  const documents = new Map();
  const requests = new Map();
  let bytes = 0;
  let readBytes = 0;
  let failures = 0;
  let discoveryComplete = true;
  const read = (value) => {
    const url = documentUrl(value);
    if (!requests.has(url)) {
      if (requests.size >= maxDocuments + maxEntries * 2 + 1) throw new Error("Catalog crawl limit exceeded.");
      if (signal?.aborted) throw new Error("Catalog refresh aborted.");
      requests.set(url, Promise.resolve().then(() => readDocument(url, {
        accept: "text/turtle", maxBytes: 1024 * 1024, signal,
      })).then((doc) => {
        readBytes += Buffer.byteLength(doc.body);
        if (readBytes > maxBytes) throw new Error("Catalog crawl byte limit exceeded.");
        return doc;
      }));
    }
    return requests.get(url);
  };
  const publicFetch = async (url) => documentResponse(await read(url));
  const retain = async (url) => {
    const doc = await read(url);
    if (documents.has(doc.url)) return;
    const size = Buffer.byteLength(doc.body);
    if (documents.size >= maxDocuments || bytes + size > maxBytes) throw new Error("Catalog snapshot limit exceeded.");
    bytes += size;
    documents.set(doc.url, doc);
  };
  const graph = await getSolidDataset(container.href, { fetch: publicFetch });
  const entries = [...new Set([...getContainedResourceUrlAll(graph),
    ...getThingAll(graph).flatMap((thing) => getUrlAll(thing, "http://www.w3.org/ns/ldp#contains"))])];
  if (entries.length > maxEntries) discoveryComplete = false;
  const webIds = new Set();
  await mapLimited(entries.slice(0, maxEntries), 6, async (entry) => {
    try {
      if (!isStatisticsUrlWithinBase(entry, container.href)) throw new Error("Invalid registry entry.");
      const dataset = await getSolidDataset(documentUrl(entry), { fetch: publicFetch });
      const thing = getThing(dataset, `${documentUrl(entry)}#it`) || getThingAll(dataset)[0];
      const webId = thing && getUrl(thing, FOAF_MEMBER);
      const safe = parseSafeStatisticsHttpUrl(webId);
      if (!safe || safe.search) throw new Error("Invalid member WebID.");
      webIds.add(safe.href);
    } catch {
      failures++;
      discoveryComplete = false;
    }
  });
  const members = (await mapLimited([...webIds].sort(), 4, async (webId) => {
    let member;
    try {
      const { podRoot, catalogResourceUrl } = await discoverMemberResources(webId, publicFetch);
      if (!isStatisticsUrlWithinBase(catalogResourceUrl, podRoot)) throw new Error("Invalid catalog reference.");
      member = { webId, catalogUrl: catalogResourceUrl, podRoot };
      const catalog = await getSolidDataset(documentUrl(catalogResourceUrl), { fetch: publicFetch });
      const root = getThing(catalog, catalogResourceUrl);
      if (!root) throw new Error("Catalog subject is missing.");
      await retain(documentUrl(catalogResourceUrl));
      const refs = [...new Set([...getUrlAll(root, `${DCAT}dataset`), ...getUrlAll(root, `${DCAT}datasetSeries`), ...getUrlAll(root, `${DCAT}record`), ...getUrlAll(root, `${DCAT}service`)])];
      if (refs.length > maxDocuments) failures++;
      // Outer member concurrency bounds total open requests; no nested fan-out.
      const visited = new Set();
      for (const ref of refs) {
        if (visited.has(ref)) continue;
        if (visited.size >= maxDocuments) { failures++; break; }
        visited.add(ref);
        try {
          if (!isStatisticsUrlWithinBase(ref, podRoot)) throw new Error("Invalid dataset reference.");
          const metadata = await getSolidDataset(documentUrl(ref), { fetch: publicFetch });
          await retain(documentUrl(ref));
          const topic = getThing(metadata, ref);
          if (topic) refs.push(...getUrlAll(topic, "http://xmlns.com/foaf/0.1/primaryTopic"),
            ...getUrlAll(topic, `${DCAT}seriesMember`),
            ...getUrlAll(topic, `${DCAT}distribution`).filter((url) => !getThing(metadata, url)));
        } catch { failures++; }
      }
    } catch {
      failures++;
      if (!member) discoveryComplete = false;
    }
    return member;
  })).filter(Boolean);
  if (signal?.aborted) throw new Error("Catalog refresh aborted.");
  return { registryUrl: container.href, members, documents: [...documents.values()],
    discoveryComplete, failureCount: failures,
    status: failures || !discoveryComplete ? "partial" : "ready" };
}
