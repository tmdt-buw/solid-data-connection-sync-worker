import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WorkerDatabase } from "../src/db.js";
import { EnvironmentalScenarioScheduler } from "../src/environmentalScenarioScheduler.js";
import {
  haversineMeters,
  parseEnvironmentalScenarioBundle,
} from "../src/environmentalScenarioModel.js";

const RUN_ID = "123e4567-e89b-42d3-a456-426614174000";
const RESET_ID = "123e4567-e89b-42d3-a456-426614174001";
const OWNER_WEBID = "https://pod.example/laura/profile/card#me";
const MARKER_URL = "https://pod.example/laura/solid-tours/public/current-run.json";
const DATA_PREFIX = "https://pod.example/laura/solid-tours/runs/";
const ACTIVITY_URL = `${DATA_PREFIX}${RUN_ID}/activity.geojson`;
const donorKeyFor = (webId) =>
  createHash("sha256").update(webId).digest("hex");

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

function singleActivityBundle(runId, activityType, { reverse = false } = {}) {
  const longitude = Number(
    ((2250 / 6_371_000) * (180 / Math.PI)).toFixed(6)
  );
  const distanceMeters = haversineMeters([0, 0], [longitude, 0]);
  const activeMinutes = activityType === "walking" ? 30 : 10;
  const activitySummary = {
    distanceMeters,
    activeMinutes,
    durationSource: "default-speed",
    derivationModel: "solid-tours-demo-v1",
    ...(activityType === "walking"
      ? {
          averagePaceMinutesPerKm: activeMinutes / (distanceMeters / 1000),
          estimatedSteps: 3000,
        }
      : {
          averageSpeedKmh:
            (distanceMeters / 1000) / (activeMinutes / 60),
        }),
  };
  return JSON.stringify({
    type: "FeatureCollection",
    properties: {
      schemaVersion: "3.0",
      source: "solid-tours",
      scenarioRunId: runId,
      donationScope: "all-completed-activities",
      activityCount: 1,
    },
    features: [{
      type: "Feature",
      properties: {
        activityType,
        completedDate: "2026-08-20",
        activitySummary,
      },
      geometry: {
        type: "MultiLineString",
        coordinates: [
          reverse ? [[longitude, 0], [0, 0]] : [[0, 0], [longitude, 0]],
        ],
      },
    }],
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

const legacyScenarioConfig = (overrides = {}) => ({
  enabled: true,
  pollSeconds: 30,
  ownerWebId: OWNER_WEBID,
  markerUrl: MARKER_URL,
  dataUrlPrefix: DATA_PREFIX,
  maxBytes: 2_097_152,
  requestTimeoutMs: 1000,
  minDonorsPerRoute: 1,
  ...overrides,
});

const workerIdentity = {
  webId: "https://pod.example/worker/profile/card#me",
  oidcIssuer: "https://pod.example/",
  clientId: "client",
  clientSecret: "secret",
};

test("legacy rekey authorization is bound to the configured former owner", () => {
  const scheduler = new EnvironmentalScenarioScheduler({
    store: {},
    authManager: {},
    scenarioConfig: legacyScenarioConfig({
      registries: [{ id: "test", url: "https://registry.example/test/" }],
    }),
    workerIdentity: {},
  });
  const configuredDonorKey = donorKeyFor(OWNER_WEBID);

  assert.equal(
    scheduler.allowsLegacyRekey({
      ownerWebId: OWNER_WEBID,
      donorKey: configuredDonorKey,
    }),
    true
  );
  assert.equal(
    scheduler.allowsLegacyRekey({
      ownerWebId: "https://pod.example/other/profile/card#me",
      donorKey: donorKeyFor("https://pod.example/other/profile/card#me"),
    }),
    false
  );
  assert.equal(
    scheduler.allowsLegacyRekey({
      ownerWebId: OWNER_WEBID,
      donorKey: "different-donor-key",
    }),
    false
  );
});

test("registry fail-closed state excludes contribution-only legacy partitions", () => {
  const scheduler = new EnvironmentalScenarioScheduler({
    store: {},
    authManager: {},
    scenarioConfig: legacyScenarioConfig({
      registries: [{ id: "test", url: "https://registry.example/test/" }],
    }),
    workerIdentity: {},
  });
  const idleState = scheduler.getPublicState();
  scheduler.publicStates.set("legacy", idleState);
  scheduler.publicStates.set("prior-space", idleState);
  scheduler.sources.set("current-donor", { dataspaceIds: ["test"] });
  scheduler.contributions.set("legacy-donor", { dataspaceIds: ["legacy"] });

  scheduler.failClosedPublicStates();

  assert.deepEqual([...scheduler.publicStates.keys()].sort(), [
    "",
    "prior-space",
    "test",
  ]);
  assert.equal(scheduler.getPublicState().status, "unavailable");
  assert.equal(scheduler.getPublicState("test").status, "unavailable");
  assert.equal(scheduler.publicStates.has("legacy"), false);
});

test("configured former owner rehydrates the legacy grant only into combined state", async () => {
  const directory = mkdtempSync(
    join(tmpdir(), "environmental-legacy-owner-rehydrate-")
  );
  const store = new WorkerDatabase(join(directory, "worker.sqlite"));
  store.activateEnvironmentalRun({
    ...publishedMarker(),
    requestId: "legacy-request",
  });
  store.claimEnvironmentalRequest(
    RUN_ID,
    "2026-08-20T12:01:00.000Z",
    "legacy",
    ["legacy"]
  );
  store.updateEnvironmentalRun(RUN_ID, {
    requestState: "sent",
    accessState: "ready",
  });
  let inboxPosts = 0;
  const source = {
    donorKey: donorKeyFor(OWNER_WEBID),
    ownerWebId: OWNER_WEBID,
    markerUrl: MARKER_URL,
    dataUrlPrefix: DATA_PREFIX,
    dataspaceIds: ["test"],
  };
  const scheduler = new EnvironmentalScenarioScheduler({
    store,
    authManager: {
      runWithServiceFetch: (action) =>
        action(async (input, init = {}) => {
          const url = String(input);
          if (url === ACTIVITY_URL && init.method === "GET") {
            return responseAt(url, singleActivityBundle(RUN_ID, "walking"), {
              status: 200,
              headers: {
                "Content-Type": "application/geo+json",
                ETag: '"activity-v1"',
              },
            });
          }
          if (init.method === "POST") inboxPosts += 1;
          throw new Error(`Unexpected service fetch: ${init.method} ${url}`);
        }),
    },
    scenarioConfig: legacyScenarioConfig({
      registries: [{ id: "test", url: "https://registry.example/test/" }],
    }),
    workerIdentity,
    publicFetch: async (input, init = {}) => {
      const url = String(input);
      if (url === MARKER_URL) {
        return responseAt(url, JSON.stringify(publishedMarker()), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === ACTIVITY_URL && init.method === "GET") {
        return responseAt(url, "", { status: 403 });
      }
      throw new Error(`Unexpected public fetch: ${init.method} ${url}`);
    },
  });

  try {
    await scheduler.processSource(source);
    const rehydrated = store.getActiveEnvironmentalRun(source.donorKey);
    assert.equal(store.getActiveEnvironmentalRun("legacy"), null);
    assert.equal(rehydrated.requestState, "sent");
    assert.equal(rehydrated.accessState, "ready");
    assert.deepEqual(rehydrated.dataspaceIds, ["legacy"]);
    assert.equal(inboxPosts, 0, "rehydration must not send another request");
    const legacyContribution = scheduler.contributions.get(source.donorKey);
    assert.deepEqual(legacyContribution.dataspaceIds, ["legacy"]);

    scheduler.sources.set(source.donorKey, source);
    scheduler.contributions.set("second-donor", {
      ...legacyContribution,
      contributorKey: "second-donor",
      dataspaceIds: ["test"],
    });
    scheduler.rebuildPublicStates();

    assert.equal(scheduler.getPublicState().status, "ready");
    assert.equal(
      scheduler.getPublicState().routes[0].aggregate.contributorCount,
      2
    );
    assert.equal(scheduler.getPublicState("test").status, "ready");
    assert.equal(
      scheduler.getPublicState("test").routes[0].aggregate.contributorCount,
      1,
      "the legacy contribution must not enter the discovered test partition"
    );
    assert.equal(scheduler.publicStates.has("legacy"), false);
    assert.equal(scheduler.getSharedPublicState().routes, null, "rehydrated old consent must not enter the shared feed");
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("protected former-owner marker fails closed against legacy history without rekey", async () => {
  const directory = mkdtempSync(
    join(tmpdir(), "environmental-protected-legacy-history-")
  );
  const store = new WorkerDatabase(join(directory, "worker.sqlite"));
  store.activateEnvironmentalRun({
    ...publishedMarker(),
    requestId: "legacy-request",
  });
  store.claimEnvironmentalRequest(
    RUN_ID,
    "2026-08-20T12:01:00.000Z",
    "legacy",
    ["legacy"]
  );
  store.updateEnvironmentalRun(RUN_ID, {
    requestState: "sent",
    accessState: "ready",
    lastSuccessAt: "2026-08-20T12:02:00.000Z",
  });
  const source = {
    donorKey: donorKeyFor(OWNER_WEBID),
    ownerWebId: OWNER_WEBID,
    markerUrl: MARKER_URL,
    dataUrlPrefix: DATA_PREFIX,
    dataspaceIds: ["test"],
  };
  const scheduler = new EnvironmentalScenarioScheduler({
    store,
    authManager: {},
    scenarioConfig: legacyScenarioConfig({
      registries: [{ id: "test", url: "https://registry.example/test/" }],
    }),
    workerIdentity: {},
    publicFetch: async (input) =>
      responseAt(String(input), "", { status: 403 }),
  });
  scheduler.contributions.set("legacy", {
    contributorKey: "legacy",
    scenarioRunId: RUN_ID,
    dataspaceIds: ["legacy"],
  });

  try {
    await assert.rejects(
      () => scheduler.processSource(source),
      (error) => error?.code === "marker-unavailable"
    );
    const legacy = store.getActiveEnvironmentalRun("legacy");
    assert.equal(store.getActiveEnvironmentalRun(source.donorKey), null);
    assert.equal(legacy.active, true);
    assert.equal(legacy.requestState, "sent");
    assert.equal(legacy.accessState, "unavailable");
    assert.equal(legacy.lastErrorCode, "marker-unavailable");
    assert.equal(scheduler.contributions.has("legacy"), false);
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("protected public marker is an expected empty signal without run history", async () => {
  for (const status of [401, 403]) {
    const directory = mkdtempSync(
      join(tmpdir(), `environmental-protected-marker-${status}-`)
    );
    const store = new WorkerDatabase(join(directory, "worker.sqlite"));
    let serviceCalls = 0;
    const scheduler = new EnvironmentalScenarioScheduler({
      store,
      authManager: {
        runWithServiceFetch: async () => {
          serviceCalls += 1;
          throw new Error("service fetch must not run without a public marker");
        },
      },
      scenarioConfig: legacyScenarioConfig(),
      workerIdentity,
      publicFetch: async (input) =>
        responseAt(String(input), "", { status }),
    });
    scheduler.lastErrorCode = "refresh-failed";
    try {
      await scheduler.run();
      assert.equal(scheduler.getPublicState().status, "idle", String(status));
      assert.equal(scheduler.getHealth().lastErrorCode, null, String(status));
      assert.equal(store.getActiveEnvironmentalRun(), null, String(status));
      assert.equal(scheduler.contributions.size, 0, String(status));
      assert.equal(serviceCalls, 0, String(status));
    } finally {
      store.db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("protected marker fails closed after a previously valid active run", async () => {
  const directory = mkdtempSync(
    join(tmpdir(), "environmental-protected-active-marker-")
  );
  const store = new WorkerDatabase(join(directory, "worker.sqlite"));
  store.activateEnvironmentalRun({
    ...publishedMarker(),
    requestId: "request-sent",
  });
  store.claimEnvironmentalRequest(
    RUN_ID,
    "2026-08-20T12:01:00.000Z",
    "legacy",
    ["legacy"]
  );
  store.updateEnvironmentalRun(RUN_ID, {
    requestState: "sent",
    accessState: "ready",
    lastSuccessAt: "2026-08-20T12:02:00.000Z",
    sourceFingerprint: "sha256-prior-valid",
  });
  const scheduler = new EnvironmentalScenarioScheduler({
    store,
    authManager: {
      runWithServiceFetch: async () => {
        throw new Error("service fetch must not run without a public marker");
      },
    },
    scenarioConfig: legacyScenarioConfig(),
    workerIdentity,
    publicFetch: async (input) =>
      responseAt(String(input), "", { status: 401 }),
  });
  scheduler.contributions.set("legacy", {
    contributorKey: "legacy",
    scenarioRunId: RUN_ID,
    etag: '"activity-v1"',
    fingerprint: "sha256-prior-valid",
    activities: [],
    dataspaceIds: ["legacy"],
  });

  try {
    await scheduler.run();
    const active = store.getActiveEnvironmentalRun();
    assert.equal(scheduler.getPublicState().status, "idle");
    assert.equal(scheduler.getHealth().lastErrorCode, "marker-unavailable");
    assert.equal(scheduler.contributions.size, 0);
    assert.equal(active.active, true);
    assert.equal(active.requestState, "sent");
    assert.equal(active.accessState, "unavailable");
    assert.equal(active.lastErrorCode, "marker-unavailable");
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("one donation discovered in five registries receives one request and is counted once", async () => {
  const directory = mkdtempSync(join(tmpdir(), "environmental-five-registries-"));
  const store = new WorkerDatabase(join(directory, "worker.sqlite"));
  const ids = ["test", "test2", "dace", "stadt-wuppertal", "timberconnect"];
  const registries = ids.map((id) => ({ id, url: `https://registry.example/${id}/` }));
  const inbox = "https://pod.example/laura/inbox/";
  const profileUrl = OWNER_WEBID.split("#")[0];
  let granted = false;
  let present = true;
  let requests = 0;
  let fullReads = 0;
  const publicFetch = async (input) => {
    const url = String(input).split("#")[0];
    const registry = registries.find((item) => item.url === url);
    let body;
    if (registry) {
      body = `@prefix ldp: <http://www.w3.org/ns/ldp#>. <${url}> a ldp:BasicContainer; ldp:contains <${url}member.ttl>.`;
    } else if (registries.some((item) => `${item.url}member.ttl` === url)) {
      body = `@prefix foaf: <http://xmlns.com/foaf/0.1/>. <#it> foaf:member <${OWNER_WEBID}>.`;
    } else if (url === profileUrl) {
      body = `@prefix pim: <http://www.w3.org/ns/pim/space#>. @prefix ldp: <http://www.w3.org/ns/ldp#>. <${OWNER_WEBID}> pim:storage <https://pod.example/laura/>; ldp:inbox <${inbox}>.`;
    } else if (url === MARKER_URL) {
      return responseAt(url, present ? JSON.stringify(publishedMarker()) : "", {
        status: present ? 200 : 404, headers: { "Content-Type": "application/json" },
      });
    } else if (url === ACTIVITY_URL) {
      return responseAt(url, "", { status: 403 });
    } else {
      throw new Error(`Unexpected public URL: ${url}`);
    }
    return responseAt(url, body, { status: 200, headers: { "Content-Type": "text/turtle" } });
  };
  const serviceFetch = async (input, init = {}) => {
    const url = String(input).split("#")[0];
    if (url === profileUrl) return publicFetch(input);
    if (url === inbox && init.method === "POST") {
      requests += 1;
      assert.match(init.body, /sdm:publicationScope "shared"/);
      return responseAt(url, "", { status: 201 });
    }
    if (url === ACTIVITY_URL) {
      if (!granted) return responseAt(url, "", { status: 403 });
      if (new Headers(init.headers).get("If-None-Match") === '"donation"') {
        return responseAt(url, null, { status: 304 });
      }
      fullReads += 1;
      return responseAt(url, singleActivityBundle(RUN_ID, "walking"), {
        status: 200, headers: { "Content-Type": "application/geo+json", ETag: '"donation"' },
      });
    }
    throw new Error(`Unexpected authenticated URL: ${url}`);
  };
  const scheduler = new EnvironmentalScenarioScheduler({
    store, workerIdentity, publicFetch,
    authManager: { runWithServiceFetch: (action) => action(serviceFetch, "service") },
    scenarioConfig: legacyScenarioConfig({ registries }),
  });
  try {
    await scheduler.run();
    assert.equal(scheduler.sources.size, 1);
    assert.equal(requests, 1);
    assert.equal(scheduler.getSharedPublicState().routes, null);
    granted = true;
    await scheduler.run();
    await scheduler.run();
    assert.equal(requests, 1);
    assert.equal(fullReads, 1);
    const shared = scheduler.getSharedPublicState();
    assert.equal(shared.routes.length, 1);
    assert.equal(shared.routes[0].aggregate.activityCount, 1);
    assert.equal(shared.routes[0].aggregate.contributorCount, 1);
    for (const id of ids) assert.deepEqual(scheduler.getPublicState(id), shared);
    assert.doesNotMatch(JSON.stringify(shared), /pod\.example|laura|scenarioRunId|requestId/);
    present = false;
    await scheduler.run();
    assert.equal(scheduler.getSharedPublicState().routes, null, "reset removes the shared result");
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("registry discovery bounds oversized input and returns a partial identity-safe result", async () => {
  const firstRegistry = "https://registry.example/first/";
  const skippedRegistry = "https://registry.example/skipped/";
  const entries = Array.from(
    { length: 6 },
    (_, index) => `${firstRegistry}member-${index}.ttl`
  );
  const fetchedUrls = [];
  const publicFetch = async (input) => {
    const url = String(input).split("#", 1)[0];
    fetchedUrls.push(url);
    let body = "";
    let status = 200;
    if (url === firstRegistry) {
      body = `@prefix ldp: <http://www.w3.org/ns/ldp#> .
        <${firstRegistry}> a ldp:BasicContainer ;
          ldp:contains ${entries.map((entry) => `<${entry}>`).join(", ")} .`;
    } else if (entries.includes(url)) {
      const index = entries.indexOf(url);
      body = `@prefix foaf: <http://xmlns.com/foaf/0.1/> .
        <#it> foaf:member <https://pod.example/member-${index}/profile/card#me> .`;
    } else {
      const profileMatch = url.match(
        /^https:\/\/pod\.example\/member-(\d+)\/profile\/card$/
      );
      if (profileMatch) {
        const index = Number(profileMatch[1]);
        const webId = `${url}#me`;
        body = `@prefix pim: <http://www.w3.org/ns/pim/space#> .
          <${webId}> pim:storage <https://pod.example/member-${index}/> .`;
      } else {
        status = 404;
      }
    }
    return responseAt(url, body, {
      status,
      headers: { "Content-Type": "text/turtle" },
    });
  };
  const scheduler = new EnvironmentalScenarioScheduler({
    store: {},
    authManager: {
      runWithServiceFetch: () => {
        throw new Error("Public registry discovery must not use service auth.");
      },
    },
    scenarioConfig: {
      enabled: true,
      registries: [
        { id: "first", url: firstRegistry },
        { id: "skipped", url: skippedRegistry },
      ],
      requestTimeoutMs: 1000,
      maxRegistriesPerPoll: 1,
      maxRegistryEntriesPerPoll: 3,
      maxRegistryMembersPerPoll: 2,
      discoveryTimeoutMs: 1000,
    },
    workerIdentity: {},
    publicFetch,
  });

  const discovery = await scheduler.discoverSources();

  assert.equal(discovery.complete, false);
  assert.equal(discovery.sources.size, 2);
  assert.equal(fetchedUrls.includes(skippedRegistry), false);
  assert.equal(
    fetchedUrls.filter((url) => entries.includes(url)).length,
    2,
    "entry work is conservatively capped by the smaller profile budget"
  );
  assert.equal(
    fetchedUrls.filter((url) => /\/profile\/card$/.test(url)).length,
    2,
    "at most two member profiles may be fetched in one poll"
  );
  scheduler.sources.set("prior-source", {
    donorKey: "prior-source",
    ownerWebId: "https://private.example/prior/profile/card#me",
    markerUrl: "https://private.example/prior/solid-tours/public/current-run.json",
    dataUrlPrefix: "https://private.example/prior/solid-tours/runs/",
    dataspaceIds: ["first"],
  });
  scheduler.reconcileSources(discovery.sources, discovery.complete);
  assert.equal(
    scheduler.sources.has("prior-source"),
    true,
    "partial discovery must retain previously known sources"
  );
  const publicState = JSON.stringify(scheduler.getPublicState());
  assert.equal(publicState.includes("pod.example"), false);
  assert.equal(publicState.includes("member-"), false);
  assert.equal(publicState.includes("private.example"), false);
});

test("registry sweeps rotate through later members and eventually reconcile removals", async () => {
  const registries = [
    { id: "first", url: "https://registry.example/first/" },
    { id: "second", url: "https://registry.example/second/" },
  ];
  const registryMembers = new Map(
    registries.map((registry) => [
      registry.url,
      Array.from({ length: 3 }, (_, index) => ({
        entry: `${registry.url}member-${index}.ttl`,
        webId: `https://pod.example/${registry.id}-${index}/profile/card#me`,
      })),
    ])
  );
  let currentPoll = [];
  const publicFetch = async (input) => {
    const url = String(input).split("#", 1)[0];
    currentPoll.push(url);
    const registry = registries.find((candidate) => candidate.url === url);
    if (registry) {
      const entries = registryMembers.get(registry.url);
      return responseAt(
        url,
        `@prefix ldp: <http://www.w3.org/ns/ldp#> .
         <${url}> a ldp:BasicContainer ;
           ldp:contains ${entries.map(({ entry }) => `<${entry}>`).join(", ")} .`,
        { headers: { "Content-Type": "text/turtle" } }
      );
    }
    const member = [...registryMembers.values()]
      .flat()
      .find(({ entry }) => entry === url);
    if (member) {
      return responseAt(
        url,
        `@prefix foaf: <http://xmlns.com/foaf/0.1/> .
         <#it> foaf:member <${member.webId}> .`,
        { headers: { "Content-Type": "text/turtle" } }
      );
    }
    const profileMatch = url.match(
      /^https:\/\/pod\.example\/(first|second)-(\d+)\/profile\/card$/
    );
    if (profileMatch) {
      const webId = `${url}#me`;
      return responseAt(
        url,
        `@prefix pim: <http://www.w3.org/ns/pim/space#> .
         <${webId}> pim:storage <https://pod.example/${profileMatch[1]}-${profileMatch[2]}/> .`,
        { headers: { "Content-Type": "text/turtle" } }
      );
    }
    return responseAt(url, "", { status: 404 });
  };
  const archived = [];
  const scheduler = new EnvironmentalScenarioScheduler({
    store: {
      archiveActiveEnvironmentalRun: (reason, donorKey) => {
        archived.push({ reason, donorKey });
      },
    },
    authManager: {
      runWithServiceFetch: () => {
        throw new Error("Public registry discovery must not use service auth.");
      },
    },
    scenarioConfig: {
      enabled: true,
      registries,
      requestTimeoutMs: 1000,
      maxRegistriesPerPoll: 1,
      maxRegistryEntriesPerPoll: 2,
      maxRegistryMembersPerPoll: 2,
      discoveryTimeoutMs: 1000,
    },
    workerIdentity: {},
    publicFetch,
  });
  const runSweep = async (maximumPolls = 8) => {
    const seenByPoll = [];
    for (let poll = 0; poll < maximumPolls; poll += 1) {
      currentPoll = [];
      const discovery = await scheduler.discoverSources();
      scheduler.reconcileSources(discovery.sources, discovery.complete);
      seenByPoll.push(
        [...discovery.sources.values()].map(({ ownerWebId }) => ownerWebId)
      );
      assert.equal(
        currentPoll.filter((url) => /member-\d+\.ttl$/.test(url)).length <= 2,
        true
      );
      assert.equal(
        currentPoll.filter((url) => /\/profile\/card$/.test(url)).length <= 2,
        true
      );
      assert.equal(
        currentPoll.filter((url) => registries.some(({ url: value }) => value === url)).length <= 1,
        true
      );
      if (discovery.complete) return seenByPoll;
    }
    assert.fail("Registry sweep did not reach a complete reconciliation point.");
  };

  const firstSweep = await runSweep();
  assert.equal(firstSweep.length, 4);
  assert.equal(
    firstSweep[1].includes("https://pod.example/second-0/profile/card#me"),
    true,
    "the later registry is visited on the next bounded poll"
  );
  assert.equal(scheduler.sources.size, 6);
  const removedWebId = "https://pod.example/second-1/profile/card#me";
  const removedDonorKey = [...scheduler.sources.values()].find(
    ({ ownerWebId }) => ownerWebId === removedWebId
  ).donorKey;
  registryMembers.set(
    registries[1].url,
    registryMembers
      .get(registries[1].url)
      .filter(({ webId }) => webId !== removedWebId)
  );

  await runSweep();

  assert.equal(scheduler.sources.size, 5);
  assert.deepEqual(archived, [
    { reason: "registry-member-missing", donorKey: removedDonorKey },
  ]);
  const publicHealth = JSON.stringify(scheduler.getHealth());
  assert.equal(publicHealth.includes("pod.example"), false);
  assert.equal(publicHealth.includes("second-1"), false);
  assert.equal(publicHealth.includes(removedDonorKey), false);
});

test("registry discovery enforces one overall poll deadline", async () => {
  const registry = "https://registry.example/slow/";
  const scheduler = new EnvironmentalScenarioScheduler({
    store: {},
    authManager: {
      runWithServiceFetch: () => {
        throw new Error("Public registry discovery must not use service auth.");
      },
    },
    scenarioConfig: {
      enabled: true,
      registries: [{ id: "slow", url: registry }],
      requestTimeoutMs: 1000,
      discoveryTimeoutMs: 20,
    },
    workerIdentity: {},
    publicFetch: (_input, { signal } = {}) =>
      new Promise((resolve, reject) => {
        const abort = () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        };
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      }),
  });
  const startedAt = Date.now();

  const discovery = await scheduler.discoverSources();

  assert.equal(discovery.complete, false);
  assert.equal(discovery.sources.size, 0);
  assert.equal(Date.now() - startedAt < 500, true);
});

test("registry discovery deadline remains active after response headers arrive", async () => {
  const registry = "https://registry.example/stalled-body/";
  const scheduler = new EnvironmentalScenarioScheduler({
    store: {},
    authManager: {
      runWithServiceFetch: () => {
        throw new Error("Public registry discovery must not use service auth.");
      },
    },
    scenarioConfig: {
      enabled: true,
      registries: [{ id: "stalled", url: registry }],
      requestTimeoutMs: 1000,
      discoveryTimeoutMs: 20,
    },
    workerIdentity: {},
    publicFetch: async (input, { signal } = {}) => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              "@prefix ldp: <http://www.w3.org/ns/ldp#> .\n"
            )
          );
          signal?.addEventListener(
            "abort",
            () => controller.error(new Error("aborted")),
            { once: true }
          );
        },
      });
      const response = new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/turtle" },
      });
      Object.defineProperty(response, "url", { value: String(input) });
      return response;
    },
  });
  const startedAt = Date.now();

  const discovery = await scheduler.discoverSources();

  assert.equal(discovery.complete, false);
  assert.equal(discovery.sources.size, 0);
  assert.equal(Date.now() - startedAt < 500, true);
});

test("one-donor public states remain isolated between configured Dataspaces", () => {
  const runA = "123e4567-e89b-42d3-a456-426614174020";
  const runB = "123e4567-e89b-42d3-a456-426614174021";
  const walking = parseEnvironmentalScenarioBundle(
    singleActivityBundle(runA, "walking"),
    { scenarioRunId: runA }
  ).activities;
  const cycling = parseEnvironmentalScenarioBundle(
    singleActivityBundle(runB, "cycling"),
    { scenarioRunId: runB }
  ).activities;
  const scheduler = new EnvironmentalScenarioScheduler({
    store: {},
    authManager: {},
    scenarioConfig: {
      enabled: true,
      registries: [
        { id: "test", url: "https://registry.example/test/" },
        { id: "test2", url: "https://registry.example/test2/" },
      ],
      minDonorsPerRoute: 1,
    },
    workerIdentity: {},
    now: () => new Date("2026-08-20T12:00:00.000Z"),
  });
  scheduler.sources = new Map([
    ["donor-a", { donorKey: "donor-a", dataspaceIds: ["test"] }],
    ["donor-b", { donorKey: "donor-b", dataspaceIds: ["test2"] }],
  ]);
  scheduler.contributions = new Map([
    [
      "donor-a",
      { contributorKey: "donor-a", dataspaceIds: ["test"], activities: walking },
    ],
    [
      "donor-b",
      {
        contributorKey: "donor-b",
        dataspaceIds: ["test2"],
        activities: cycling,
      },
    ],
  ]);

  scheduler.rebuildPublicStates();

  const testState = scheduler.getPublicState("test");
  const test2State = scheduler.getPublicState("test2");
  assert.equal(testState.status, "ready");
  assert.equal(test2State.status, "ready");
  assert.equal(testState.routes.length, 1);
  assert.equal(test2State.routes.length, 1);
  assert.equal(testState.routes[0].aggregate.contributorCount, 1);
  assert.equal(test2State.routes[0].aggregate.contributorCount, 1);
  assert.equal(testState.routes[0].aggregate.walking.activityCount, 1);
  assert.equal(testState.routes[0].aggregate.cycling, null);
  assert.equal(test2State.routes[0].aggregate.walking, null);
  assert.equal(test2State.routes[0].aggregate.cycling.activityCount, 1);
  assert.equal(scheduler.hasPublicDataspaceId("test"), true);
  assert.equal(scheduler.hasPublicDataspaceId("test2"), true);
  assert.equal(scheduler.hasPublicDataspaceId("stadt-wuppertal"), false);
  assert.equal(scheduler.getSharedPublicState().routes, null, "old scoped consent is never shared");

  // Only the first donor approved the new public-display request. Finding that
  // same donation through all five registries must not multiply its activity.
  scheduler.contributions.get("donor-a").publicationScope = "shared";
  scheduler.contributions.get("donor-a").dataspaceIds = ["test", "test2", "dace", "stadt-wuppertal", "timberconnect"];
  scheduler.rebuildPublicStates();
  const shared = scheduler.getSharedPublicState();
  assert.equal(shared.routes.length, 1);
  assert.equal(shared.routes[0].aggregate.activityCount, 1);
  assert.equal(shared.routes[0].aggregate.contributorCount, 1);
  assert.equal(shared.routes[0].aggregate.cycling, null, "legacy contribution cannot affect shared metrics");
  shared.routes.length = 0;
  assert.equal(scheduler.getSharedPublicState().routes.length, 1, "callers cannot mutate the cached state");
  scheduler.failClosedPublicStates();
  assert.equal(scheduler.getSharedPublicState().routes, null);
});

test("scheduler publishes each Dataspace route and activity statistics from one donor", async () => {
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
  const sourceA = source("hannah", "donor-a", runA);
  const sourceB = source("user-b", "donor-b", runB);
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
        singleActivityBundle(
          activitySource.runId,
          activitySource.donorKey === "donor-a" ? "walking" : "cycling",
          { reverse: activitySource.donorKey === "donor-b" }
        ),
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
      minDonorsPerRoute: 1,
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
    const waitingForGrant = scheduler.getPublicState("test");
    assert.equal(waitingForGrant.status, "idle");
    assert.equal(waitingForGrant.routes, null);
    grants.set("donor-a", true);
    await scheduler.run();
    const oneDonor = scheduler.getPublicState("test");
    assert.equal(oneDonor.status, "ready");
    assert.equal(oneDonor.routes.length, 1);
    assert.equal(oneDonor.routes[0].aggregate.contributorCount, 1);
    assert.equal(oneDonor.routes[0].aggregate.activityCount, 1);
    assert.equal(oneDonor.routes[0].aggregate.distanceKm, 2.3);
    assert.equal(oneDonor.routes[0].aggregate.walking.activityCount, 1);
    assert.equal(oneDonor.routes[0].aggregate.cycling, null);

    grants.set("donor-b", true);
    await scheduler.run();
    const twoDonors = scheduler.getPublicState("test");
    assert.equal(twoDonors.status, "ready");
    assert.equal(twoDonors.routes.length, 1);
    assert.equal(twoDonors.routes[0].aggregate.contributorCount, 2);
    assert.equal(twoDonors.routes[0].aggregate.activityCount, 2);
    assert.equal(twoDonors.routes[0].aggregate.distanceKm, 2.3);
    assert.equal(twoDonors.routes[0].aggregate.walking.activityCount, 1);
    assert.equal(twoDonors.routes[0].aggregate.cycling.activityCount, 1);
    const serialized = JSON.stringify(twoDonors);
    for (const secret of ["hannah", "user-b", "donor-a", "donor-b", runA, runB, "pod.example"]) {
      assert.equal(serialized.includes(secret), false, secret);
    }
    const invalidPartition = scheduler.getPublicState("__proto__");
    assert.equal(invalidPartition.schemaVersion, 2);
    assert.equal(invalidPartition.status, "idle");
    assert.equal(invalidPartition.routes, null);

    grants.set("donor-a", false);
    await scheduler.run();
    const afterRevoke = scheduler.getPublicState("test");
    assert.equal(afterRevoke.status, "ready");
    assert.equal(afterRevoke.routes.length, 1);
    assert.equal(afterRevoke.routes[0].aggregate.contributorCount, 1);
    assert.equal(afterRevoke.routes[0].aggregate.walking, null);
    assert.equal(afterRevoke.routes[0].aggregate.cycling.activityCount, 1);
    assert.equal(store.getActiveEnvironmentalRun("donor-a").accessState, "revoked");
    assert.equal(store.getActiveEnvironmentalRun("donor-b").accessState, "ready");
    assert.equal(posts, 2, "a donor/run receives at most one request");
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("single-donor scheduler publishes sanitized results and handles grant, revoke, and reset", async () => {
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
    assert.equal(scheduler.getPublicState().status, "idle");
    assert.equal(scheduler.getPublicState().routes, null);
    assert.equal(store.getActiveEnvironmentalRun().accessState, "waiting");
    assert.equal(inboxPosts, 1);
    assert.match(requestBody, /sdm:requestedMode acl:Read/);
    assert.match(requestBody, /sdm:purpose "completed-route-shared-public-display"/);
    assert.match(requestBody, /sdm:publicationScope "shared"/);
    assert.equal(store.getActiveEnvironmentalRun().publicationScope, "shared");
    assert.equal(scheduler.getSharedPublicState().routes, null, "sending a request is not consent");

    await scheduler.run();
    assert.equal(inboxPosts, 1, "same run must not post twice");

    granted = true;
    await scheduler.run();
    const oneDonorState = scheduler.getPublicState();
    assert.deepEqual(scheduler.getSharedPublicState(), oneDonorState);
    assert.equal(oneDonorState.status, "ready");
    assert.equal(oneDonorState.routes.length, 2);
    assert.equal(
      oneDonorState.routes.every(
        ({ aggregate }) => aggregate.contributorCount === 1
      ),
      true
    );
    assert.equal(
      oneDonorState.routes.some(
        ({ aggregate }) => aggregate.walking?.activityCount === 1
      ),
      true
    );
    assert.equal(
      oneDonorState.routes.some(
        ({ aggregate }) => aggregate.cycling?.activityCount === 1
      ),
      true
    );
    assert.equal(scheduler.contributions.size, 1);
    assert.equal(store.getActiveEnvironmentalRun().accessState, "ready");
    assert.equal(fullActivityGets, 1);

    await scheduler.run();
    assert.equal(scheduler.getPublicState().status, "ready");
    assert.equal(conditionalActivityGets, 1);
    assert.equal(scheduler.getSharedPublicState().routes.length, 2, "conditional refresh retains the approved scope");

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
    assert.equal(restartedScheduler.getPublicState().routes.length, 2);
    assert.equal(restartedScheduler.getSharedPublicState().routes.length, 2);
    assert.equal(restartedScheduler.contributions.size, 1);
    assert.equal(fullActivityGets, 2, "restart must rehydrate without a 304");

    activityChanged = true;
    await restartedScheduler.run();
    assert.equal(restartedScheduler.getPublicState().status, "idle");
    assert.equal(restartedScheduler.contributions.size, 0);
    assert.equal(restartedScheduler.getHealth().lastErrorCode, "snapshot-mutated");

    granted = false;
    await restartedScheduler.run();
    assert.equal(restartedScheduler.getPublicState().status, "idle");
    assert.equal(restartedScheduler.getPublicState().routes, null);
    assert.equal(restartedScheduler.getSharedPublicState().routes, null);
    assert.equal(store.getActiveEnvironmentalRun().accessState, "revoked");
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

test("scheduler refuses a scenario resource that is publicly readable without authentication", async () => {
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
    assert.equal(state.status, "idle");
    assert.equal(state.routes, null);
    assert.equal(scheduler.getHealth().lastErrorCode, "resource-is-public");
    assert.equal(serviceCalls, 0);
    assert.equal(store.getActiveEnvironmentalRun().requestState, "not-requested");
  } finally {
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});


for (const mode of ["new", "allowlisted", "other-account"]) {
  test(`continuous donation: ${mode}, refresh, restart and revoke`, async () => {
    const store = new WorkerDatabase(":memory:");
    let marker = publishedMarker();
    let bundle = JSON.parse(activityBundle());
    if (mode === "new") {
      marker.donationMode = "continuous";
      bundle.properties.donationMode = "continuous";
    }
    let granted = false;
    let requests = 0;
    let requestBody = "";
    const serviceFetch = async (input, init = {}) => {
      const url = String(input).split("#")[0];
      if (url === ACTIVITY_URL) return responseAt(url, granted ? JSON.stringify(bundle) : "", {
        status: granted ? 200 : 403, headers: { "Content-Type": "application/geo+json", ETag: '"v1"' },
      });
      if (url.endsWith("/profile/card")) return responseAt(url,
        `<${OWNER_WEBID}> <http://www.w3.org/ns/ldp#inbox> <https://pod.example/laura/inbox/>.`,
        { status: 200, headers: { "Content-Type": "text/turtle" } });
      if (url.endsWith("/inbox/") && init.method === "POST") {
        requests++; requestBody = init.body;
        return responseAt(url, "", { status: 201 });
      }
      throw new Error(`Unexpected service request ${url}`);
    };
    const options = {
      store, workerIdentity,
      scenarioConfig: legacyScenarioConfig({ legacyContinuousWebIds: mode === "allowlisted" ? [OWNER_WEBID] : [] }),
      authManager: { runWithServiceFetch: action => action(serviceFetch) },
      publicFetch: async input => String(input) === MARKER_URL
        ? responseAt(MARKER_URL, JSON.stringify(marker), { status: 200 })
        : responseAt(ACTIVITY_URL, "", { status: 403 }),
    };
    let scheduler = new EnvironmentalScenarioScheduler(options);
    try {
      await scheduler.run();
      assert.equal(requests, 1);
      assert.equal(store.getActiveEnvironmentalRun().donationMode, mode === "new" ? "continuous" : "snapshot");
      if (mode === "new") {
        assert.match(requestBody, /completed-route-shared-public-display-continuous/);
        assert.match(requestBody, /future until you revoke/);
      }
      granted = true;
      await scheduler.run();
      assert.equal(scheduler.getSharedPublicState().routes.length, 2);
      marker.donationMode = "continuous";
      bundle.properties.donationMode = "continuous";
      bundle.features.push(structuredClone(bundle.features[0]));
      bundle.properties.activityCount++;
      await scheduler.run();
      if (mode === "other-account") {
        assert.equal(scheduler.getSharedPublicState().routes, null);
        assert.equal(scheduler.getHealth().lastErrorCode, "donation-mode-mismatch");
        assert.equal(store.getActiveEnvironmentalRun().donationMode, "snapshot");
      } else {
        assert.equal(store.getActiveEnvironmentalRun().donationMode, "continuous");
        for (let refresh = 0; refresh < 2; refresh++) {
          scheduler = new EnvironmentalScenarioScheduler({ ...options, scenarioConfig: legacyScenarioConfig() });
          await scheduler.run();
          const walking = scheduler.getSharedPublicState().routes.find(route => route.aggregate.walking);
          assert.equal(walking.aggregate.walking.activityCount, 2);
          assert.equal(walking.aggregate.contributorCount, 1);
          assert.equal(scheduler.contributions.size, 1);
        }
        granted = false;
        await scheduler.run();
        assert.equal(scheduler.getSharedPublicState().routes, null);
        assert.equal(store.getActiveEnvironmentalRun().accessState, "revoked");
      }
      assert.equal(requests, 1, "updates reuse the original grant");
    } finally { store.db.close(); }
  });
}
