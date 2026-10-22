import { Parser, Store } from 'n3';
export const ENVIRONMENTAL_PROFILE = 'https://solid-community-server.tmdt.info/gesundestal/public/environmental/environmental-observations-v1.schema.json';
const DCAT = 'http://www.w3.org/ns/dcat#', DCT = 'http://purl.org/dc/terms/';
const TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', TOPIC = 'http://xmlns.com/foaf/0.1/primaryTopic';
const document = url => url.split('#')[0];
function inside(value, root) {
  try { const u = new URL(value), r = new URL(root); return u.protocol === 'https:' && u.origin === r.origin && u.pathname.startsWith(r.pathname) && !u.username && !u.password && !u.search && !u.hash; } catch { return false; }
}
export function environmentalCatalogSources(snapshot) {
  const docs = new Map(snapshot.documents.map(d => [d.url, d]));
  const sources = new Map();
  for (const member of snapshot.members) {
    const marker = member.webId.indexOf('/profile/');
    if (marker < 0) continue;
    const root = member.webId.slice(0, marker) + '/';
    try {
      const catalog = docs.get(document(member.catalogUrl));
      if (!catalog || !inside(catalog.url, root)) continue;
      const store = new Store(new Parser({ baseIRI: catalog.url }).parse(catalog.body));
      const refs = [...store.getObjects(member.catalogUrl, DCAT + 'dataset', null), ...store.getObjects(member.catalogUrl, DCAT + 'record', null)];
      for (const ref of refs) {
        const doc = docs.get(document(ref.value));
        if (!doc || !inside(doc.url, root)) continue;
        try {
          const graph = new Store(new Parser({ baseIRI: doc.url }).parse(doc.body));
          if (!graph.countQuads(doc.url, TYPE, DCAT + 'CatalogRecord', null)) continue;
          const topics = graph.getObjects(doc.url, TOPIC, null);
          if (topics.length !== 1 || !topics[0].value.startsWith(doc.url + '#') || !graph.countQuads(topics[0], TYPE, DCAT + 'Dataset', null)) continue;
          const topic = topics[0];
          for (const dist of graph.getObjects(topic, DCAT + 'distribution', null)) {
            if (!dist.value.startsWith(doc.url + '#') || !graph.countQuads(dist, TYPE, DCAT + 'Distribution', null) ||
                !graph.countQuads(dist, DCT + 'conformsTo', ENVIRONMENTAL_PROFILE, null)) continue;
            const downloads = graph.getObjects(dist, DCAT + 'downloadURL', null);
            if (downloads.length !== 1 || downloads[0].termType !== 'NamedNode' || !inside(downloads[0].value, root) || !/\.json(?:\.gz)?$/.test(downloads[0].value)) continue;
            const sourceUrl = downloads[0].value;
            sources.set(sourceUrl, { sourceUrl, catalogUrl: topic.value,
              name: graph.getObjects(topic, DCT + 'title', null)[0]?.value || topic.value,
              schemaUrl: ENVIRONMENTAL_PROFILE });
          }
        } catch { /* A malformed record cannot prevent other public stations. */ }
      }
    } catch { /* A malformed catalog cannot add sources. */ }
  }
  return [...sources.values()].slice(0, 64);
}
