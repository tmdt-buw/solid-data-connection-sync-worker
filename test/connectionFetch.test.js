import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { connectionFetch, connectionTarget } from "../src/connectionFetch.js";
test("private literals, local names, credentials and non-HTTP protocols fail before connection", () => {
  for (const url of ["http://127.0.0.1/", "https://10.1.2.3/", "http://localhost/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "file:///etc/passwd", "https://a:b@example.org/"]) {
    assert.throws(() => connectionTarget(url), /target/);
  }
  assert.equal(connectionTarget("https://example.org/data").internal, false);
});
test("explicit operator exceptions work, redirects and oversized responses remain rejected", async t => {
  const server = http.createServer((req, res) => {
    if (req.url === "/redirect") { res.writeHead(302, { Location: "http://10.1.2.3/" }); res.end(); }
    else { res.setHeader("Content-Type", "application/json"); res.end('{"value":42}'); }
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = "http://127.0.0.1:" + server.address().port;
  const options = { internalOrigins: [base] };
  assert.deepEqual(await (await connectionFetch(base, options)).json(), { value: 42 });
  await assert.rejects(connectionFetch(base+"/redirect", options), /redirect/);
  await assert.rejects(connectionFetch(base, { ...options, maxBytes: 3 }), /size/);
});
