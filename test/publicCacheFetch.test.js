import assert from "node:assert/strict";
import test from "node:test";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { gzipSync } from "node:zlib";
import { fetchPublicDocument } from "../src/publicCacheFetch.js";

const payload = { location: { lat: 51.29, lon: 7.21 }, entries: [{ captured_at: "2026-09-01T12:00:00Z" }] };

function mockPod(t, mediaType, bytes) {
  const requests = [];
  const mocked = t.mock.method(https, "request", (url, options, callback) => {
    requests.push(options);
    const req = new EventEmitter();
    req.destroy = error => { if (error) req.emit("error", error); req.emit("close"); };
    req.end = () => queueMicrotask(() => {
      const accepted = options.headers.Accept.split(",").map(part => part.split(";", 1)[0].trim());
      const res = new PassThrough();
      // Model CSS refusing conversion of an unaccepted binary representation.
      res.statusCode = accepted.includes(mediaType) || accepted.includes("*/*") ? 200 : 501;
      res.headers = { "content-type": mediaType };
      callback(res);
      res.end(bytes);
      req.emit("close");
    });
    return req;
  });
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  return requests;
}

for (const mediaType of ["application/gzip", "application/x-gzip", "application/octet-stream"]) {
  test(`public fetch reads and decodes a Pod gzip stored as ${mediaType}`, async t => {
    const requests = mockPod(t, mediaType, gzipSync(JSON.stringify(payload)));
    const doc = await fetchPublicDocument("https://example.org/weather.json.gz");
    assert.equal(doc.contentType, "application/json");
    assert.deepEqual(JSON.parse(doc.body), payload);
    assert.equal(requests[0].headers["Accept-Encoding"], "identity");
    assert.equal(requests[0].headers.Authorization, undefined);
  });
}

test("accepting x-gzip still rejects a truncated gzip body", async t => {
  const bytes = gzipSync(JSON.stringify(payload));
  mockPod(t, "application/x-gzip", bytes.subarray(0, bytes.length - 8));
  await assert.rejects(fetchPublicDocument("https://example.org/weather.json.gz"), /unexpected end/i);
});
