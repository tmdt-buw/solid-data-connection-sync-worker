import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { StatisticsFleet } from "../src/statisticsFleet.js";
import { config } from "../src/config.js";
config.workerWebId ||= "https://pod.example/worker/profile#me";
const base = "https://pod.example/stats/", newBase = "https://pod.example/new-stats/";
const reader = "https://pod.example/admin/profile#me";
const plan = podBaseUrl => ({ podBaseUrl, adminWebIds: [reader], enabled: false, workerWebId: config.workerWebId });
test("ACLs are backed up before writes and removed readers are revoked", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stats-policy-")); t.after(() => fs.rm(dir, { recursive: true }));
  await fs.writeFile(path.join(dir,"statistics-policy.json"), JSON.stringify([plan(base)]));
  const writes = [];
  const fetch = async (url, init = {}) => {
    if (init.method === "PUT") { writes.push({url,body:init.body}); return new Response("", {status:201}); }
    return new Response("# previous ACL", {status:200, headers:{"content-type":"text/turtle"}});
  };
  const fleet = new StatisticsFleet({ plans: [], stateDirectory:dir, authManager:{ runWithServiceFetch:fn=>fn(fetch) } });
  await fleet.reconcile();
  assert.ok(writes.length); assert.ok(writes.every(w=>!String(w.body).includes(reader)));
  const backup = path.join(dir,"statistics-acl-backups",fleet.getPolicyHealth().fingerprint);
  assert.ok((await fs.readdir(backup)).length >= 7);
  assert.ok(fleet.getPolicyHealth().ready);
});
test("partial destination changes stay journaled so rollback revokes new grants", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "stats-policy-")); t.after(() => fs.rm(dir, { recursive: true }));
  await fs.writeFile(path.join(dir,"statistics-policy.json"), JSON.stringify([plan(base)]));
  let fail=true; const writes=[];
  const fetch = async (url, init={}) => {
    if (init.method==='PUT') { if(fail)throw Error('simulated failure');writes.push({url,body:init.body});return new Response('',{status:201}); }
    return new Response('# old ACL',{status:200,headers:{'content-type':'text/turtle'}});
  };
  const authManager={runWithServiceFetch:fn=>fn(fetch)};
  const fleet=new StatisticsFleet({plans:[plan(newBase)],stateDirectory:dir,authManager});
  await assert.rejects(()=>fleet.reconcile());
  assert.match(await fs.readFile(path.join(dir,'statistics-policy-targets.json'),'utf8'),/new-stats/);
  fail=false;
  await new StatisticsFleet({plans:[plan(base)],stateDirectory:dir,authManager}).reconcile();
  assert.ok(writes.some(w=>w.url.startsWith(newBase)));
  assert.ok(writes.filter(w=>w.url.startsWith(newBase)).every(w=>!String(w.body).includes(reader)));
});
