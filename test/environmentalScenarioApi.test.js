import test from "node:test";
import assert from "node:assert/strict";
import { environmentalScenarioResponse } from "../src/environmentalScenarioApi.js";

const stateFor = (dataspaceId) => ({
  schemaVersion: 2,
  status: "ready",
  routes: [{ routeKey: `route-${dataspaceId}` }],
});

const scheduler = {
  hasPublicDataspaceId: (dataspaceId) => ["test", "test2"].includes(dataspaceId),
  getPublicState: stateFor,
};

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
