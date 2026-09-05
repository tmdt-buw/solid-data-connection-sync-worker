import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { environmentalScenarioResponse, isSharedEnvironmentalOriginAllowed, registerSharedEnvironmentalScenarioRoute } from "../src/environmentalScenarioApi.js";

const stateFor = (dataspaceId) => ({
  schemaVersion: 2,
  status: "ready",
  routes: [{ routeKey: `route-${dataspaceId}` }],
});

const scheduler = {
  hasPublicDataspaceId: (dataspaceId) => ["test", "test2"].includes(dataspaceId),
  getPublicState: stateFor,
};

test("shared route serves the same approved state to five origins and localhost only", async () => {
  const origins = ["test", "test2", "dace", "stadt-wuppertal", "timberconnect"]
    .map((id) => `https://solid-dataspace-${id}.tmdt.info`);
  const app = express();
  const sharedState = stateFor("shared");
  registerSharedEnvironmentalScenarioRoute(app, { getSharedPublicState: () => sharedState }, origins);
  // The shared handler must not grant localhost access to the rest of the API.
  app.use((_req, res) => res.status(403).json({ error: "private" }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const origin of [...origins, "http://localhost:5173", "http://127.0.0.1:8080", "http://[::1]:4173"]) {
      const response = await fetch(`${base}/environmental/scenario/shared?dataspaceId=ignored`, { headers: { Origin: origin } });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("access-control-allow-origin"), origin);
      assert.equal(response.headers.get("access-control-allow-credentials"), null);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.match(response.headers.get("vary"), /Origin/);
      assert.deepEqual(await response.json(), sharedState);
    }
    for (const origin of ["https://unrelated.example", "null", "http://localhost.attacker.example", "http://localhost:5173/path"]) {
      assert.equal(isSharedEnvironmentalOriginAllowed(origin, origins), false);
      const response = await fetch(`${base}/environmental/scenario/shared`, { headers: { Origin: origin } });
      assert.equal(response.status, 403);
      assert.equal(response.headers.get("access-control-allow-origin"), null);
    }
    const privateResponse = await fetch(`${base}/participants`, { method: "POST", headers: { Origin: "http://localhost:5173" } });
    assert.equal(privateResponse.status, 403);
    assert.equal(privateResponse.headers.get("access-control-allow-origin"), null);
    assert.equal((await fetch(`${base}/environmental/scenario/shared`, { method: "POST" })).status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("environmental endpoint selection requires one explicit valid Dataspace id", () => {
  assert.deepEqual(environmentalScenarioResponse(scheduler), {
    status: 400,
    body: { error: "dataspaceId is required." },
  });
  assert.deepEqual(environmentalScenarioResponse(scheduler, ["test"]), {
    status: 400,
    body: { error: "dataspaceId must be a single value." },
  });
  assert.deepEqual(environmentalScenarioResponse(scheduler, "../test"), {
    status: 400,
    body: { error: "dataspaceId is invalid." },
  });
  assert.deepEqual(environmentalScenarioResponse(scheduler, "unknown"), {
    status: 404,
    body: { error: "Dataspace partition was not found." },
  });
});

test("environmental endpoint selection keeps Dataspace partitions separate", () => {
  const testResponse = environmentalScenarioResponse(scheduler, "test");
  const test2Response = environmentalScenarioResponse(scheduler, "test2");

  assert.equal(testResponse.status, 200);
  assert.equal(test2Response.status, 200);
  assert.equal(testResponse.body.routes[0].routeKey, "route-test");
  assert.equal(test2Response.body.routes[0].routeKey, "route-test2");
  assert.notDeepEqual(testResponse.body, test2Response.body);
});
