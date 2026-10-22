import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { loadPublicCatalog } from "../src/publicCatalogCache.js";
import { PublicCacheScheduler } from "../src/publicCacheScheduler.js";
import { registerPublicCacheRoutes } from "../src/publicCacheApi.js";
import { fetchPublicDocument, publicLookup } from "../src/publicCacheFetch.js";
import { gunzipSync } from "node:zlib";

const registry = { id: "test", url: "https://registry.example/public/test/" };
const entry = `${registry.url}alice.ttl`;
const pod = "https://pod.example/alice/";
const webId = `${pod}profile/card#me`;
const root = `${pod}catalog/cat.ttl`;
const dataset = `${pod}catalog/ds/weather.ttl`;
const restricted = `${pod}catalog/ds/private.ttl`;
const settings = { enabled: true, monitoringIntervalMs: 3600000, catalogIntervalMs: 300000, refreshTimeoutMs: 1000 };
function fixture() {
  const resources = new Map([
    [registry.url, `<${registry.url}> <http://www.w3.org/ns/ldp#contains> <${entry}>.`],
    [entry, `<#it> <http://xmlns.com/foaf/0.1/member> <${webId}>.`],
    [`${pod}profile/card`, `<#me> <http://www.w3.org/ns/pim/space#storage> <${pod}>; <https://w3id.org/solid-dcat-profile#catalog> <${root}#it>.`],
    [root, `<#it> <http://www.w3.org/ns/dcat#dataset> <ds/weather.ttl#it>, <ds/private.ttl#it>.`],
    [dataset, `<#it> a <http://www.w3.org/ns/dcat#Dataset>; <http://www.w3.org/ns/dcat#distribution> <#dist>. <#dist> <http://www.w3.org/ns/dcat#downloadURL> <${pod}private-health.json>.`],
  ]);
  const calls = [];
  const readDocument = async (url, options) => {
    calls.push({ url, options });
    if (!resources.has(url)) throw Object.assign(new Error("forbidden"), { status: 403 });
    return { url, body: resources.get(url), contentType: "text/turtle" };
  };
  return { resources, calls, readDocument };
}

test("public catalog caches RDF metadata with original bases, never private distributions or profile bodies", async () => {
  const { readDocument, calls } = fixture();
  const result = await loadPublicCatalog(registry, readDocument);
  assert.equal(result.status, "partial");
  assert.equal(result.discoveryComplete, true);
  assert.deepEqual(result.members, [{ webId, catalogUrl: `${root}#it`, podRoot: pod }]);
  assert.deepEqual(result.documents.map((d) => d.url).sort(), [root, dataset].sort());
  assert.ok(calls.some((c) => c.url === restricted));
  assert.ok(!calls.some((c) => c.url === `${pod}private-health.json`));
  assert.ok(calls.every((c) => !c.options.headers && !c.options.credentials));
});

test("registry membership failures do not hide authenticated members through a false complete snapshot", async () => {
  const { resources, readDocument } = fixture();
  resources.set(registry.url, `<${registry.url}> <http://www.w3.org/ns/ldp#contains> <${entry}>, <https://evil.example/outside.ttl>.`);
  const result = await loadPublicCatalog(registry, readDocument);
  assert.equal(result.discoveryComplete, false);
  assert.equal(result.members.length, 1);
});

test("catalog crawling is bounded by entries, bytes and abort", async () => {
  const { readDocument } = fixture();
  const bounded = await loadPublicCatalog(registry, readDocument, { maxEntries: 0 });
  assert.equal(bounded.discoveryComplete, false);
  assert.equal(bounded.documents.length, 0);
  await assert.rejects(loadPublicCatalog(registry, readDocument, { maxBytes: 1 }), /byte limit/);
  await assert.rejects(loadPublicCatalog(registry, readDocument, { signal: AbortSignal.abort() }), /aborted/);
});

test("monitoring refresh is single-flight, atomic, expires, and drops denied sources", async () => {
  let now = 1000;
  let finish;
  let denied = false;
  const wait = new Promise((resolve) => { finish = resolve; });
  const source = "https://pod.example/public/weather.json";
  const scheduler = new PublicCacheScheduler({ settings, registries: [], sources: [source], now: () => now,
    readDocument: async (url) => { await wait; if (denied) throw new Error("403"); return { url, body: "{}", contentType: "application/json" }; } });
  const first = scheduler.refreshMonitoring();
  assert.equal(scheduler.refreshMonitoring(), first);
  assert.equal(scheduler.getMonitoring(source), null);
  finish();
  await first;
  assert.equal(gunzipSync(scheduler.getMonitoring(source).compressedBody).toString(), "{}");
  assert.equal(scheduler.getMonitoring(source).body, undefined);
  now += settings.monitoringIntervalMs;
  assert.equal(scheduler.getMonitoring(source), null);
  await scheduler.refreshMonitoring();
  assert.ok(scheduler.getMonitoring(source));
  denied = true;
  await scheduler.refreshMonitoring();
  assert.equal(scheduler.getMonitoring(source), null);
});

test("catalog refresh replaces snapshots, removing metadata that is no longer public", async () => {
  const { resources, readDocument } = fixture();
  const scheduler = new PublicCacheScheduler({ settings, registries: [registry], sources: [], readDocument });
  await scheduler.refreshCatalogs();
  const previous = scheduler.getCatalog(registry.url);
  assert.equal(previous.documents.length, 2);
  resources.delete(dataset);
  await scheduler.refreshCatalogs();
  const next = scheduler.getCatalog(registry.url);
  assert.notEqual(previous.revision, next.revision);
  assert.deepEqual(next.documents.map((d) => d.url), [root]);
  resources.delete(registry.url);
  await scheduler.refreshCatalogs();
  assert.equal(scheduler.getCatalog(registry.url), null);
});

test("public transport rejects internal, credential-bearing and plaintext targets before connecting", async () => {
  for (const url of ["http://example.org/", "https://127.0.0.1/", "https://[::1]/", "https://10.0.0.1/", "https://name:secret@example.org/", "https://example.org/#fragment"]) {
    await assert.rejects(fetchPublicDocument(url), /Invalid public cache URL/);
  }
});

test("DNS connection lookup rejects rebinding and mixed public/private answers", async () => {
  const run = (addresses) => new Promise((resolve, reject) => publicLookup("public.example", { all: true },
    (error, result) => error ? reject(error) : resolve(result),
    (_host, _options, callback) => callback(null, addresses)));
  const publicAddress = { address: "93.184.216.34", family: 4 };
  assert.deepEqual(await run([publicAddress]), [publicAddress]);
  for (const address of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "192.168.1.1", "::1", "fc00::1", "::ffff:127.0.0.1"]) {
    await assert.rejects(run([publicAddress, { address, family: address.includes(":") ? 6 : 4 }]), /non-public address/);
  }
});

test("registries share anonymous source reads without merging their membership", async () => {
  const { resources, readDocument, calls } = fixture();
  const second = { id: "second", url: "https://registry.example/public/second/" };
  resources.set(second.url, `<${second.url}> <http://www.w3.org/ns/ldp#contains> <${second.url}member.ttl>.`);
  resources.set(`${second.url}member.ttl`, `<#it> <http://xmlns.com/foaf/0.1/member> <${webId}>.`);
  const scheduler = new PublicCacheScheduler({ settings, registries: [registry, second], sources: [], readDocument });
  await scheduler.refreshCatalogs();
  assert.equal(calls.filter((c) => c.url === dataset).length, 1);
  assert.equal(scheduler.getCatalog(second.url).registryUrl, second.url);
  assert.equal(scheduler.getCatalog(registry.url).registryUrl, registry.url);
});

test("cache API is read-only, paginated, revision-pinned and limited to configured public sources", async () => {
  const { readDocument } = fixture();
  const scheduler = new PublicCacheScheduler({ settings, registries: [registry], sources: [], readDocument });
  await scheduler.refreshCatalogs();
  const snapshot = scheduler.getCatalog(registry.url);
  snapshot.documents = Array.from({ length: 21 }, (_, i) => ({ url: `${pod}catalog/ds/${i}.ttl`, body: "", contentType: "text/turtle" }));
  const app = express();
  registerPublicCacheRoutes(app, scheduler, { version: "test", allowedOrigins: ["https://app.example"] });
  app.use((_req, res) => res.sendStatus(403));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const path = `/public-cache/catalog?registry=${encodeURIComponent(registry.url)}`;
  try {
    const response = await fetch(base + path, { headers: { Origin: "http://localhost:5173" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:5173");
    assert.equal(response.headers.get("access-control-allow-credentials"), null);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const page = await response.json();
    assert.equal(page.documents.length, 20);
    assert.equal(page.nextOffset, 20);
    const last = await (await fetch(`${base}${path}&offset=20&revision=${page.revision}`)).json();
    assert.equal(last.documents.length, 1);
    assert.equal(last.nextOffset, null);
    for (const [suffix, status] of [["&offset=20", 400], ["&offset=-1", 400], ["&revision=old", 409], ["&registry=duplicate", 400]]) {
      assert.equal((await fetch(base + path + suffix)).status, status);
    }
    assert.equal((await fetch(base + path, { headers: { Origin: "https://attacker.example" } })).status, 403);
    assert.equal((await fetch(base + path, { method: "POST" })).status, 403);
    assert.equal((await fetch(`${base}/public-cache/monitoring?source=https://127.0.0.1/`)).status, 404);
    const health = await (await fetch(`${base}/public-cache/health`)).json();
    assert.ok(health.capabilities.includes("shared-tours-v2"));
    assert.equal(health.version, "test");
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test("monitoring API serves precompressed complete JSON and negotiates identity without leaking source headers", async () => {
  const url = "https://pod.example/public/weather.json";
  const body = JSON.stringify({ history: Array.from({ length: 1000 }, (_, i) => ({ time: i, value: 21 })) });
  let requests = 0;
  const scheduler = new PublicCacheScheduler({ settings, registries: [], sources: [url], readDocument: async () => {
    requests++;
    return { url, body, contentType: "application/json" };
  } });
  const app = express();
  registerPublicCacheRoutes(app, scheduler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const target = `http://127.0.0.1:${server.address().port}/public-cache/monitoring?source=${encodeURIComponent(url)}`;
  try {
    assert.equal((await fetch(target)).status, 503);
    assert.equal(requests, 0); // Reads cannot trigger cache population.
    await scheduler.refreshMonitoring();
    for (const encoding of ["gzip", "identity", "gzip;q=0, identity"]) {
      const response = await fetch(target, { headers: { "Accept-Encoding": encoding } });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("vary"), /Accept-Encoding/);
      assert.equal(response.headers.get("content-encoding"), encoding === "gzip" ? "gzip" : null);
      assert.equal(await response.text(), body);
    }
    assert.equal(requests, 1);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});


test("record-only discovery caches separate distribution metadata without dereferencing data or schemas", async () => {
  const { resources, calls, readDocument } = fixture();
  const distribution = `${pod}metadata/distribution.ttl`;
  resources.set(`${pod}profile/card`, `<#me> <http://www.w3.org/ns/pim/space#storage> <${pod}>; <http://purl.org/sdp/terms#catalog> <${root}#it>.`);
  resources.set(root, `<#it> a <http://www.w3.org/ns/dcat#Catalog>; <http://www.w3.org/ns/dcat#record> <${dataset}>.`);
  resources.set(dataset, `<> a <http://www.w3.org/ns/dcat#CatalogRecord>; <http://xmlns.com/foaf/0.1/primaryTopic> <#it>. <#it> a <http://www.w3.org/ns/dcat#Dataset>; <http://www.w3.org/ns/dcat#distribution> <${distribution}#it>.`);
  resources.set(distribution, `<#it> a <http://www.w3.org/ns/dcat#Distribution>; <http://www.w3.org/ns/dcat#downloadURL> <${pod}private-health.json>; <http://purl.org/dc/terms/conformsTo> <${pod}schema.ttl>.`);
  const result = await loadPublicCatalog(registry, readDocument);
  assert.equal(result.status, "ready");
  assert.deepEqual(result.documents.map(item => item.url).sort(), [root, dataset, distribution].sort());
  assert.ok(!calls.some(call => [pod + "private-health.json", pod + "schema.ttl"].includes(call.url)));
});
