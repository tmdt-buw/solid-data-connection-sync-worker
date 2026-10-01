import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { decodePublicDocument } from "../src/publicDocumentDecode.js";
import { PublicCacheScheduler } from "../src/publicCacheScheduler.js";
import { PUBLIC_MONITORING_SOURCES } from "../src/publicMonitoringSources.js";

const payload = { profile: "Garten °C", entries: [{ captured_at: "2026-09-01T12:00:00Z", measurements: { temperature: { state: "21", attributes: { unit_of_measurement: "°C" } } } }] };

test("gzip source becomes lossless JSON for the existing cache API", async () => {
  const document = await decodePublicDocument(gzipSync(JSON.stringify(payload)), "application/gzip", 10000);
  assert.equal(document.contentType, "application/json");
  assert.deepEqual(JSON.parse(document.body), payload);
});

test("plain JSON and Turtle remain unchanged", async () => {
  for (const [text, type] of [[JSON.stringify(payload), "application/json"], ['<> a <https://example.test/Type>.', "text/turtle"]]) {
    assert.deepEqual(await decodePublicDocument(Buffer.from(text), type, 10000), { body: text, contentType: type });
  }
});

test("truncated gzip, invalid JSON and excessive expansion are rejected", async () => {
  const bytes = gzipSync(JSON.stringify(payload));
  await assert.rejects(decodePublicDocument(bytes.subarray(0, bytes.length - 8), "application/gzip", 10000));
  await assert.rejects(decodePublicDocument(gzipSync("broken JSON"), "application/gzip", 10000));
  await assert.rejects(decodePublicDocument(gzipSync('"' + "x".repeat(10000) + '"'), "application/gzip", 100));
});

test("scheduler caches the gzip station with bounded decoded size", async () => {
  const source = PUBLIC_MONITORING_SOURCES.find(url => url.endsWith("weatherstation_garden.json.gz"));
  assert.ok(source);
  const calls = [];
  const scheduler = new PublicCacheScheduler({
    settings: { refreshTimeoutMs: 5000, monitoringIntervalMs: 1000 }, sources: [source], registries: [],
    readDocument: async (url, options) => {
      calls.push(options);
      return { url, ...await decodePublicDocument(gzipSync(JSON.stringify(payload)), "application/gzip", options.maxDecodedBytes) };
    },
  });
  await scheduler.refreshMonitoring();
  assert.equal(calls[0].maxBytes, 32 * 1024 * 1024);
  assert.equal(calls[0].maxDecodedBytes, 128 * 1024 * 1024);
  assert.deepEqual(JSON.parse((await decodePublicDocument(scheduler.monitoring.get(source).compressedBody, "application/gzip", 10000)).body), payload);
});
