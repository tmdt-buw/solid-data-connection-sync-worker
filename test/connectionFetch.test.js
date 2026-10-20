import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { gzipSync } from "node:zlib";
import { connectionFetch, connectionTarget } from "../src/connectionFetch.js";
test("private literals, local names, credentials and non-HTTP protocols fail before connection", () => {
  for (const url of ["http://127.0.0.1/", "https://10.1.2.3/", "http://localhost/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "file:///etc/passwd", "https://a:b@example.org/"]) {
    assert.throws(() => connectionTarget(url), /target/);
  }
  assert.equal(connectionTarget("https://example.org/data").internal, false);
});
test("manual redirects expose only their response and binary transport decodes HTTP gzip losslessly", async t => {
  const bytes=Buffer.from([37,80,68,70,45,0,128,255]);
  const server=http.createServer((req,res)=>{
    if(req.url==="/redirect"){res.writeHead(302,{Location:"https://files.example/export"});res.end();}
    else{res.writeHead(200,{"Content-Type":"application/pdf","Content-Encoding":"gzip"});res.end(gzipSync(bytes));}
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const base="http://127.0.0.1:"+server.address().port;
  const options={internalOrigins:[base]};
  const redirected=await connectionFetch(base+"/redirect",{...options,redirect:"manual"});
  assert.equal(redirected.status,302);assert.equal(redirected.headers.get("location"),"https://files.example/export");
  const response=await connectionFetch(base,options);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
  await assert.rejects(connectionFetch(base,{...options,maxBytes:7}),/size/);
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
