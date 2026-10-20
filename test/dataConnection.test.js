import test from "node:test";
import assert from "node:assert/strict";
import { sealConnectionSecret, openConnectionSecret } from "../src/connectionSecrets.js";
import { decryptManagerSecret } from "../src/secrets.js";
import { fetchCustomApi } from "../src/restApi.js";
import { appendHistory, recoverHistory } from "../src/connectionHistory.js";

const webId = "https://pod.example/alice/profile/card#me";
const key = "a-test-key-with-at-least-thirty-two-characters";
const entry = { captured_at: "2026-10-20T10:00:00Z", body: { x: 1 } };
test("sealed credentials are authenticated and bound to owner and connection", () => {
  const secret = sealConnectionSecret("test-value", webId, "one", key);
  assert.equal(openConnectionSecret(secret, webId, "one", key), "test-value");
  assert.throws(() => openConnectionSecret(secret, webId, "two", key));
  assert.throws(() => openConnectionSecret(secret, webId + "bob", "one", key));
  assert.throws(() => openConnectionSecret(secret, webId, "one", key + "changed"));
  assert.throws(() => sealConnectionSecret("test", webId, "one", ""));
});
test("both legacy manager token encodings remain readable", () => {
  const name = "custom-connection-one", secret = "test-only-credential";
  const bytes = Buffer.from(`${webId}|${name}|solid-dataspace-manager-demo`);
  const encoded = Buffer.from([...Buffer.from(secret)].map((b,i) => b ^ bytes[i % bytes.length])).toString("base64");
  assert.equal(decryptManagerSecret(encoded, webId, name), secret);
  assert.equal(decryptManagerSecret("demo-xor-v1:" + encoded, webId, name), secret);
});
test("REST uses confirmed JSON POST, Basic auth, selection and same-origin pagination", async () => {
  const calls = [];
  const result = await fetchCustomApi({ endpoint: "https://api.example/items", method: "POST",
    authType: "basic", authSecret: "test-only", options: { username: "alice", requestBody: '{"q":"x"}',
      readOnlyPost: true, responsePath: "/items", nextPagePath: "/next", maxPages: 2 } },
  { fetcher: async (url, options) => {
    calls.push({url,options});
    return Response.json({items:[calls.length],next:calls.length===1?"/items?page=2":null});
  } });
  assert.deepEqual(result.body,[1,2]); assert.equal(calls[0].options.body.toString(),'{"q":"x"}');
  assert.equal(calls[0].options.headers.Authorization,undefined);
  assert.equal(calls[0].options.headers.authorization,"Basic "+Buffer.from("alice:test-only").toString("base64"));
});
test("REST rejects cross-origin pagination, loops, page truncation and invalid JSON", async () => {
  const base={endpoint:"https://api.example/items",options:{nextPagePath:"/next",maxPages:2}};
  for (const next of ["https://other.example/data","https://api.example/items"])
    await assert.rejects(fetchCustomApi(base,{fetcher:async()=>Response.json({next})}), /Pagination/);
  await assert.rejects(fetchCustomApi({...base,options:{nextPagePath:"/next",maxPages:1}},
    {fetcher:async()=>Response.json({next:"/page2"})}), /More pages/);
  await assert.rejects(fetchCustomApi({endpoint:base.endpoint},{fetcher:async()=>new Response('{"broken":',{headers:{"content-type":"application/json"}})}), /invalid JSON/);
  for (const method of ["DELETE","PATCH","PUT","POST"]) await assert.rejects(fetchCustomApi({...base,method}), /supports|Confirm/);
});
test("truncated history only recovers complete entries of the known schema", () => {
  const broken=JSON.stringify({profile:"Custom API Response",entries:[entry,entry]}).slice(0,-12);
  assert.deepEqual(recoverHistory(broken).entries,[entry]);
  assert.throws(()=>recoverHistory('{"profile":"Other","entries":['+JSON.stringify(entry)));
  assert.throws(()=>recoverHistory('{"profile":"Custom API Response","entries":[{"captured_at":'));
});
function memoryHistory(initial, { failBackup=false, conflict=false }={}) {
  const target="https://pod.example/alice/connections/test/data.json";
  const files=new Map(initial===null?[]:[[target,initial]]);
  const writes=[];
  const fetch=async(url,opts={})=>{
    if(opts.method!=="PUT")return files.has(url)?new Response(files.get(url),{headers:{etag:'"version1"'}}):new Response(null,{status:404});
    writes.push({url,...opts});
    if(url!==target&&failBackup)return new Response(null,{status:403});
    if(url===target&&conflict)return new Response(null,{status:412});
    files.set(url,opts.body);return new Response(null,{status:201});
  };
  return {target,files,writes,fetch};
}
test("corrupt history is backed up before a conditional repair and append",async()=>{
  const raw=JSON.stringify({profile:"Custom API Response",entries:[entry,entry]}).slice(0,-12);
  const state=memoryHistory(raw);
  await appendHistory(state.fetch,state.target,{profile:"Custom API Response"},entry);
  assert.match(state.writes[0].url,/backup-/);assert.equal(state.writes[0].body,raw);
  assert.equal(state.writes[1].headers["If-Match"],'"version1"');
  assert.equal(JSON.parse(state.files.get(state.target)).entries.length,2);
});
test("backup failure and concurrent edits never overwrite the original",async()=>{
  const raw=JSON.stringify({profile:"Custom API Response",entries:[entry,entry]}).slice(0,-12);
  for(const settings of [{failBackup:true},{conflict:true}]){
    const state=memoryHistory(raw,settings);
    await assert.rejects(appendHistory(state.fetch,state.target,{},entry));
    assert.equal(state.files.get(state.target),raw);
  }
});
test("history rolls over without discarding complete old entries",async()=>{
  const state=memoryHistory(JSON.stringify({profile:"Custom API Response",entries:Array.from({length:505},()=>entry)}));
  const result=await appendHistory(state.fetch,state.target,{profile:"Custom API Response"},entry);
  assert.equal(result.archived,6);
  assert.equal(JSON.parse(state.files.get(state.target)).entries.length,500);
  assert.equal(JSON.parse([...state.files.entries()].find(([url])=>url.includes(".archive-"))[1]).entries.length,6);
});
