import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkerDatabase } from "../src/db.js";
import { EnvironmentalScenarioScheduler } from "../src/environmentalScenarioScheduler.js";
import { haversineMeters } from "../src/environmentalScenarioModel.js";

const RUN_ID = "123e4567-e89b-42d3-a456-426614174000";
const RESET_ID = "123e4567-e89b-42d3-a456-426614174001";
const OWNER_WEBID = "https://pod.example/laura/profile/card#me";
const MARKER_URL = "https://pod.example/laura/solid-tours/public/current-run.json";
const DATA_PREFIX = "https://pod.example/laura/solid-tours/runs/";
const ACTIVITY_URL = `${DATA_PREFIX}${RUN_ID}/activity.geojson`;

const responseAt = (url, body, init) => {
  const response = new Response(body, init);
  Object.defineProperty(response, "url", { value: url });
  return response;
};

function activityBundle(runId = RUN_ID, { reverse = false } = {}) {
  const longitude = Number(
    ((2250 / 6_371_000) * (180 / Math.PI)).toFixed(6)
  );
  const distanceMeters = haversineMeters([0, 0], [longitude, 0]);
  const cyclingLongitude = 0.01;
  const cyclingDistanceMeters = haversineMeters([0, 0], [cyclingLongitude, 0]);
  const features = [{
    type: "Feature",
    properties: {
      activityType: "walking",
      completedDate: "2026-08-20",
      name: "private tour name",
      activitySummary: {
        distanceMeters,
        activeMinutes: 30,
        durationSource: "default-speed",
        derivationModel: "solid-tours-demo-v1",
        averagePaceMinutesPerKm: 30 / (distanceMeters / 1000),
        estimatedSteps: 3000,
      },
    },
    geometry: {
      type: "MultiLineString",
      coordinates: [reverse ? [[longitude, 0], [0, 0]] : [[0, 0], [longitude, 0]]],
    },
  }, {
    type: "Feature",
    properties: {
      activityType: "cycling",
      completedDate: "2026-08-21",
      activitySummary: {
        distanceMeters: cyclingDistanceMeters,
        activeMinutes: 5,
        durationSource: "gpx",
        derivationModel: "solid-tours-demo-v1",
        averageSpeedKmh: (cyclingDistanceMeters / 1000) / (5 / 60),
      },
    },
    geometry: {
      type: "MultiLineString",
      coordinates: [reverse ? [[cyclingLongitude, 0], [0, 0]] : [[0, 0], [cyclingLongitude, 0]]],
    },
  }];
  return JSON.stringify({
    type: "FeatureCollection",
    properties: {
      schemaVersion: "3.0",
      source: "solid-tours",
      scenarioRunId: runId,
      donationScope: "all-completed-activities",
      activityCount: features.length,
    },
    features,
  });
}

const publishedMarker = () => ({
  schemaVersion: 1,
  source: "solid-tours",
  status: "published",
  scenarioRunId: RUN_ID,
  datasetIdentifier: `solid-tours-activity-${RUN_ID}`,
  catalogDatasetUrl: "https://pod.example/catalog/activity.ttl#it",
  distributionUrl: ACTIVITY_URL,
  publishedAt: "2026-08-20T12:00:00.000Z",
});

test("multi-donor scheduler aggregates reversed routes and revokes one donor only", async () => {
  const directory = mkdtempSync(join(tmpdir(), "environmental-multi-scheduler-"));
  const store = new WorkerDatabase(join(directory, "worker.sqlite"));
  const runA = "123e4567-e89b-42d3-a456-426614174030";
  const runB = "123e4567-e89b-42d3-a456-426614174031";
  const source = (name, donorKey, runId) => ({
    donorKey,
    ownerWebId: `https://pod.example/${name}/profile/card#me`,
    markerUrl: `https://pod.example/${name}/solid-tours/public/current-run.json`,
    dataUrlPrefix: `https://pod.example/${name}/solid-tours/runs/`,
    dataspaceIds: ["test"],
    runId,
  });
  const sourceA = source("alice", "donor-a", runA);
  const sourceB = source("bob", "donor-b", runB);
  const activityUrl = (item) =>
    `${item.dataUrlPrefix}${item.runId}/activity.geojson`;
  const markerFor = (item) => ({
    schemaVersion: 1,
    source: "solid-tours",
    status: "published",
    scenarioRunId: item.runId,
    datasetIdentifier: `solid-tours-activity-${item.runId}`,
    catalogDatasetUrl: `https://pod.example/catalog/${item.donorKey}.ttl#it`,
    distributionUrl: activityUrl(item),
    publishedAt: "2026-08-20T12:00:00.000Z",
  });
  const grants = new Map([["donor-a", false], ["donor-b", false]]);
  let posts = 0;
  const byActivityUrl = new Map([
    [activityUrl(sourceA), sourceA],
    [activityUrl(sourceB), sourceB],
  ]);
  const byMarkerUrl = new Map([
    [sourceA.markerUrl, sourceA],
    [sourceB.markerUrl, sourceB],
  ]);

  const publicFetch = async (input, init = {}) => {
    const url = String(input);
    const markerSource = byMarkerUrl.get(url);
    if (markerSource) {
      return responseAt(url, JSON.stringify(markerFor(markerSource)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (byActivityUrl.has(url) && init.method === "GET") {
      return responseAt(url, "", { status: 403 });
    }
    throw new Error(`Unexpected public fetch: ${init.method} ${url}`);
  };
  const serviceFetch = async (input, init = {}) => {
    const url = String(input).split("#", 1)[0];
    const activitySource = byActivityUrl.get(url);
    if (activitySource) {
      if (!grants.get(activitySource.donorKey)) {
        return responseAt(url, "", { status: 403 });
      }
      if (init.headers?.["If-None-Match"] === `"${activitySource.donorKey}"`) {
        return responseAt(url, null, { status: 304 });
      }
      return responseAt(
        url,
        activityBundle(activitySource.runId, {
          reverse: activitySource.donorKey === "donor-b",
        }),
        {
          status: 200,
          headers: {
            "Content-Type": "application/geo+json",
            ETag: `"${activitySource.donorKey}"`,
          },
        }
      );
    }
    for (const item of [sourceA, sourceB]) {
      if (url === item.ownerWebId.split("#", 1)[0]) {
        return responseAt(
          url,
          `@prefix ldp: <http://www.w3.org/ns/ldp#> .\n<${item.ownerWebId}> ldp:inbox <https://pod.example/${item.donorKey}/inbox/> .`,
          { status: 200, headers: { "Content-Type": "text/turtle" } }
        );
      }
      if (url === `https://pod.example/${item.donorKey}/inbox/`) {
        posts += 1;
        return responseAt(url, "", { status: 201 });
      }
    }
    throw new Error(`Unexpected service fetch: ${init.method} ${url}`);
  };
  const scheduler = new EnvironmentalScenarioScheduler({
    store,
    authManager: { runWithServiceFetch: (action) => action(serviceFetch, "service") },
    scenarioConfig: {
      enabled: true,
      pollSeconds: 30,
      registries: [{ id: "test", url: "https://registry.example/members/" }],
      minDonorsPerRoute: 2,
      maxBytes: 2_097_152,
      requestTimeoutMs: 1000,
    },
    workerIdentity: {
      webId: "https://pod.example/worker/profile/card#me",
      oidcIssuer: "https://pod.example/",
      clientId: "client",
      clientSecret: "secret",
    },
    publicFetch,
  });
  scheduler.discoverSources = async () => ({
    sources: new Map([[sourceA.donorKey, sourceA], [sourceB.donorKey, sourceB]]),
    complete: true,
  });

  try {
    await scheduler.run();
    assert.equal(posts, 2);
    const belowThreshold = scheduler.getPublicState("test");
    assert.equal(belowThreshold.status, "idle");
    assert.equal(belowThreshold.routes, null);
    grants.set("donor-a", true);
    grants.set("donor-b", true);
    await scheduler.run();
    const ready = scheduler.getPublicState("test");
    assert.equal(ready.status, "ready");
    assert.equal(ready.routes.length, 2);
    assert.equal(ready.routes.every((route) => route.aggregate.contributorCount === 2), true);
    const serialized = JSON.stringify(ready);
    for (const secret of ["alice", "bob", "donor-a", "donor-b", runA, runB, "pod.example"]) {
      assert.equal(serialized.includes(secret), false, secret);
    }
    const invalidPartition = scheduler.getPublicState("__proto__");
    assert.equal(invalidPartition.schemaVersion, 2);
    assert.equal(invalidPartition.status, "idle");
    assert.equal(invalidPartition.routes, null);

    grants.set("donor-a", false);
    await scheduler.run();
    const afterRevoke = scheduler.getPublicState("test");
    assert.equal(afterRevoke.status, "idle");
    assert.equal(afterRevoke.routes, null);
    assert.equal(store.getActiveEnvironmentalRun("donor-a").accessState, "revoked");
    assert.equal(store.getActiveEnvironmentalRun("donor-b").accessState, "ready");
    assert.equal(posts, 2, "a donor/run receives at most one request");
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("scheduler posts once, publishes after ACL grant, and clears on revoke/reset", async () => {
  const directory = mkdtempSync(join(tmpdir(), "environmental-scheduler-"));
  const store = new WorkerDatabase(join(directory, "worker.sqlite"));
  let marker = publishedMarker();
  let granted = false;
  let inboxPosts = 0;
  let requestBody = "";
  let fullActivityGets = 0;
  let conditionalActivityGets = 0;
  let activityChanged = false;

  const publicFetch = async (input, init = {}) => {
    const url = String(input);
    if (url === MARKER_URL && init.method === "GET") {
      return responseAt(url, JSON.stringify(marker), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === ACTIVITY_URL && init.method === "GET") {
      assert.equal(init.headers?.Range, "bytes=0-0");
      return responseAt(url, "", { status: 403 });
    }
    throw new Error(`Unexpected public fetch: ${init.method} ${url}`);
  };

  const serviceFetch = async (input, init = {}) => {
    const url = String(input).split("#", 1)[0];
    if (url === ACTIVITY_URL && init.method === "GET") {
      if (!granted) return responseAt(url, "", { status: 403 });
      if (
        init.headers?.["If-None-Match"] === '"activity-v1"' &&
        !activityChanged
      ) {
        conditionalActivityGets += 1;
        return responseAt(url, null, { status: 304 });
      }
      fullActivityGets += 1;
      const body = activityChanged
        ? JSON.stringify({
            ...JSON.parse(activityBundle()),
            properties: {
              ...JSON.parse(activityBundle()).properties,
              unexpectedMutableValue: true,
            },
          })
        : activityBundle();
      return responseAt(url, body, {
            status: 200,
            headers: {
              "Content-Type": "application/geo+json",
              ETag: activityChanged ? '"activity-v2"' : '"activity-v1"',
            },
          });
    }
    if (url === "https://pod.example/laura/profile/card") {
      const turtle = `
        @prefix ldp: <http://www.w3.org/ns/ldp#> .
        <${OWNER_WEBID}> ldp:inbox <https://pod.example/laura/inbox/> .
      `;
      return responseAt(url, turtle, {
        status: 200,
        headers: { "Content-Type": "text/turtle" },
      });
    }
    if (url === "https://pod.example/laura/inbox/" && init.method === "POST") {
      inboxPosts += 1;
      requestBody = String(init.body || "");
      return responseAt(url, "", {
        status: 201,
        headers: { Location: "access-request.ttl" },
      });
    }
    throw new Error(`Unexpected service fetch: ${init.method} ${url}`);
  };

  const scheduler = new EnvironmentalScenarioScheduler({
    store,
    authManager: {
      runWithServiceFetch: (action) => action(serviceFetch, "service"),
    },
    scenarioConfig: {
      enabled: true,
      pollSeconds: 30,
      ownerWebId: OWNER_WEBID,
      markerUrl: MARKER_URL,
      dataUrlPrefix: DATA_PREFIX,
      maxBytes: 2_097_152,
      requestTimeoutMs: 1000,
      minDonorsPerRoute: 1,
    },
    workerIdentity: {
      webId: "https://pod.example/worker/profile/card#me",
      oidcIssuer: "https://pod.example/",
      clientId: "client",
      clientSecret: "secret",
    },
    publicFetch,
  });

  try {
    await scheduler.run();
    assert.equal(scheduler.getPublicState().status, "waiting-for-consent");
    assert.equal(inboxPosts, 1);
    assert.match(requestBody, /sdm:requestedMode acl:Read/);

    await scheduler.run();
    assert.equal(inboxPosts, 1, "same run must not post twice");

    granted = true;
    await scheduler.run();
    const ready = scheduler.getPublicState();
    assert.equal(ready.status, "ready");
    assert.equal(ready.schemaVersion, 2);
    assert.equal(ready.routes.length, 2);
    assert.equal(ready.routes[0].track.type, "MultiLineString");
    assert.equal(
      ready.routes.some(
        (route) => route.aggregate.walking?.averageEstimatedSteps === 3000
      ),
      true
    );
    assert.equal(ready.routes[0].aggregate.notice, "derived-not-measured");
    const serialized = JSON.stringify(ready);
    assert.equal(serialized.includes("private tour name"), false);
    assert.equal(serialized.includes(ACTIVITY_URL), false);
    assert.equal(serialized.includes(OWNER_WEBID), false);
    assert.equal(fullActivityGets, 1);

    await scheduler.run();
    assert.equal(scheduler.getPublicState().status, "ready");
    assert.equal(conditionalActivityGets, 1);

    const restartedScheduler = new EnvironmentalScenarioScheduler({
      store,
      authManager: {
        runWithServiceFetch: (action) => action(serviceFetch, "service"),
      },
      scenarioConfig: scheduler.config,
      workerIdentity: scheduler.workerIdentity,
      publicFetch,
    });
    await restartedScheduler.run();
    assert.equal(restartedScheduler.getPublicState().status, "ready");
    assert.equal(fullActivityGets, 2, "restart must rehydrate without a 304");

    activityChanged = true;
    await restartedScheduler.run();
    assert.equal(
      restartedScheduler.getPublicState().status,
      "invalid",
      "a published run snapshot must be immutable"
    );

    granted = false;
    await restartedScheduler.run();
    const revoked = restartedScheduler.getPublicState();
    assert.equal(revoked.status, "revoked");
    assert.equal(revoked.routes, null);
    assert.equal(inboxPosts, 1);

    marker = {
      schemaVersion: 1,
      source: "solid-tours",
      status: "reset",
      scenarioRunId: RESET_ID,
      publishedAt: "2026-08-20T13:00:00.000Z",
    };
    await restartedScheduler.run();
    assert.equal(restartedScheduler.getPublicState().status, "idle");
    assert.equal(store.getActiveEnvironmentalRun(), null);
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("scheduler refuses a scenario resource that is anonymously readable", async () => {
  const directory = mkdtempSync(join(tmpdir(), "environmental-public-"));
  const store = new WorkerDatabase(join(directory, "worker.sqlite"));
  let serviceCalls = 0;
  const scheduler = new EnvironmentalScenarioScheduler({
    store,
    authManager: {
      runWithServiceFetch: async () => {
        serviceCalls += 1;
        throw new Error("service fetch must not run for a public resource");
      },
    },
    scenarioConfig: {
      enabled: true,
      pollSeconds: 30,
      ownerWebId: OWNER_WEBID,
      markerUrl: MARKER_URL,
      dataUrlPrefix: DATA_PREFIX,
      maxBytes: 2_097_152,
      requestTimeoutMs: 1000,
      minDonorsPerRoute: 1,
    },
    workerIdentity: {
      webId: "https://pod.example/worker/profile/card#me",
      oidcIssuer: "https://pod.example/",
      clientId: "client",
      clientSecret: "secret",
    },
    publicFetch: async (input, init = {}) => {
      const url = String(input);
      if (url === MARKER_URL) {
        return responseAt(url, JSON.stringify(publishedMarker()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === ACTIVITY_URL && init.method === "GET") {
        assert.equal(init.headers?.Range, "bytes=0-0");
        return responseAt(url, activityBundle(), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${init.method} ${url}`);
    },
  });

  try {
    await scheduler.run();
    const state = scheduler.getPublicState();
    assert.equal(state.status, "invalid");
    assert.equal(state.routes, null);
    assert.equal(serviceCalls, 0);
    assert.equal(store.getActiveEnvironmentalRun().requestState, "not-requested");
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
