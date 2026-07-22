import test from "node:test";
import assert from "node:assert/strict";
import {
  deriveSurveyEventSources,
  ensureStatisticsContainers,
  eventSourceContainerChain,
  listContainerResources,
  reconcileEventSourceAcl,
  reconcileStatisticsAcl,
  statisticsUrls,
} from "../src/statisticsPod.js";

const response = (status = 201) => ({ ok: status >= 200 && status < 300, status });

test("survey sources derive only from canonical non-legacy catalog instances", () => {
  const sources = deriveSurveyEventSources([
    {
      id: "test",
      label: "Test",
      url: "https://pod.example/statistics/events/catalog-instances/test/downloads/",
      legacy: false,
    },
    {
      id: "legacy",
      label: "Legacy",
      url: "https://pod.example/statistics/events/downloads/",
      legacy: true,
    },
  ]);
  assert.deepEqual(sources.map(({ id, url }) => ({ id, url })), [
    {
      id: "test",
      url: "https://pod.example/statistics/events/catalog-instances/test/survey-responses/",
    },
  ]);
  assert.throws(() =>
    deriveSurveyEventSources([
      {
        id: "test",
        url: "https://pod.example/statistics/events/catalog-instances/dace/downloads/",
      },
    ])
  );
  assert.throws(() =>
    deriveSurveyEventSources([
      {
        id: "test",
        url: "https://pod.example/statistics/events/downloads/",
      },
    ])
  );
});

test("statistics ACLs keep raw data private and grant admins activity ownership plus snapshot read", async () => {
  const writes = [];
  const fetch = async (url, options) => {
    writes.push({ url, body: options.body });
    return response();
  };
  const base = "https://pod.example/statistics/";
  const worker = "https://pod.example/worker/profile#me";
  const admin = "https://pod.example/admin/profile#me";
  await reconcileStatisticsAcl(base, fetch, worker, [admin]);
  assert.equal(writes.length, 7);

  const activity = writes.find((write) =>
    write.url.endsWith("statistics/activity/.acl")
  );
  const activityWorkerRule = activity.body
    .split("<#worker>")[1]
    .split("<#admin1>")[0];
  const activityAdminRule = activity.body.split("<#admin1>")[1];
  assert.match(
    activityWorkerRule,
    /acl:mode acl:Read, acl:Control/
  );
  assert.doesNotMatch(activityWorkerRule, /acl:Append|acl:Write|acl:default/);
  assert.match(
    activityAdminRule,
    /acl:mode acl:Read, acl:Append, acl:Write, acl:Control/
  );
  assert.match(activityAdminRule, /acl:default/);

  const downloads = writes.find((write) => write.url.endsWith("events/downloads/.acl"));
  const workerRule = downloads.body
    .split("<#worker>")[1]
    .split("<#authenticatedAppend>")[0];
  const authenticatedRule = downloads.body.split("<#authenticatedAppend>")[1];
  assert.match(workerRule, /acl:default/);
  assert.match(authenticatedRule, /acl:AuthenticatedAgent/);
  assert.match(authenticatedRule, /acl:mode acl:Append/);
  assert.doesNotMatch(authenticatedRule, /acl:default/);
  assert.equal(downloads.body.includes(admin), false);
  const state = writes.find((write) => write.url.endsWith("state/.acl"));
  assert.equal(state.body.includes(admin), false);
  const baseAcl = writes.find((write) => write.url.endsWith("statistics/.acl"));
  const eventsAcl = writes.find((write) => write.url.endsWith("events/.acl"));
  assert.equal(baseAcl.body.includes(admin), false);
  assert.equal(eventsAcl.body.includes(admin), false);
  const snapshots = writes.find((write) => write.url.endsWith("snapshots/.acl"));
  assert.match(snapshots.body.split("<#admin1>")[1], /acl:mode acl:Read/);
  assert.doesNotMatch(snapshots.body.split("<#admin1>")[1], /acl:Control/);
  const months = writes.find((write) => write.url.endsWith("snapshots/months/.acl"));
  assert.match(months.body.split("<#admin1>")[1], /acl:mode acl:Read/);
  assert.doesNotMatch(months.body.split("<#admin1>")[1], /acl:Control/);
});

test("ACL reconciliation removes admins omitted from the new configuration", async () => {
  const writes = [];
  const fetch = async (url, options) => {
    writes.push({ url, body: options.body });
    return response();
  };
  const base = "https://pod.example/statistics/";
  const worker = "https://pod.example/worker/profile#me";
  const oldAdmin = "https://pod.example/old/profile#me";
  const newAdmin = "https://pod.example/new/profile#me";
  await reconcileStatisticsAcl(base, fetch, worker, [oldAdmin]);
  writes.length = 0;
  await reconcileStatisticsAcl(base, fetch, worker, [newAdmin]);
  for (const write of writes) {
    assert.equal(write.body.includes(oldAdmin), false);
    const grantsNewAdmin =
      write.url.endsWith("statistics/activity/.acl") ||
      write.url.endsWith("snapshots/.acl") ||
      write.url.endsWith("snapshots/months/.acl");
    assert.equal(write.body.includes(newAdmin), grantsNewAdmin);
  }
});

test("statistics URLs reserve a dedicated central activity container", () => {
  assert.equal(
    statisticsUrls("https://pod.example/statistics").activity,
    "https://pod.example/statistics/activity/"
  );
});

test("statistics provisioning creates the dedicated activity container", async () => {
  const requests = [];
  const fetch = async (url, options = {}) => {
    const method = options.method || "GET";
    requests.push({ url: String(url), method });
    const result = new Response("", {
      status: method === "PUT" ? 201 : 404,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(result, "url", { value: String(url) });
    return result;
  };

  await ensureStatisticsContainers("https://pod.example/statistics/", fetch);

  assert.deepEqual(
    requests
      .filter(({ method }) => method === "PUT")
      .map(({ url }) => url),
    [
      "https://pod.example/statistics/",
      "https://pod.example/statistics/activity/",
      "https://pod.example/statistics/events/",
      "https://pod.example/statistics/events/downloads/",
      "https://pod.example/statistics/snapshots/",
      "https://pod.example/statistics/snapshots/months/",
      "https://pod.example/statistics/state/",
    ]
  );
});

test("container listings exclude external LDP references", async () => {
  const container = "https://pod.example/statistics/events/downloads/";
  const safe = `${container}event.ttl`;
  const turtle = `
@prefix ldp: <http://www.w3.org/ns/ldp#> .
<${container}> a ldp:BasicContainer ;
  ldp:contains <${safe}>, <https://external.example.org/ssrf.ttl>,
    <https://127.0.0.1/private.ttl> .
`;
  const fetch = async (url) => {
    const result = new Response(turtle, {
      status: 200,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(result, "url", { value: String(url) });
    return result;
  };
  const diagnostics = [];
  const resources = await listContainerResources(container, fetch, {
    onUnsafeResource: (diagnostic) => diagnostics.push(diagnostic),
  });
  assert.deepEqual(resources, [safe]);
  assert.deepEqual(diagnostics, [
    { code: "container-unsafe-reference" },
    { code: "container-unsafe-reference" },
  ]);
});

test("nested event source provisioning derives every container below the statistics base", () => {
  assert.deepEqual(
    eventSourceContainerChain(
      "https://pod.example/statistics/",
      "https://pod.example/statistics/events/catalog-instances/test/downloads/"
    ),
    [
      "https://pod.example/statistics/events/",
      "https://pod.example/statistics/events/catalog-instances/",
      "https://pod.example/statistics/events/catalog-instances/test/",
      "https://pod.example/statistics/events/catalog-instances/test/downloads/",
    ]
  );
  assert.throws(
    () => eventSourceContainerChain(
      "https://pod.example/statistics/",
      "https://other.example/events/test/"
    ),
    /not allowed/
  );
  assert.throws(
    () =>
      eventSourceContainerChain(
        "https://pod.example/statistics/",
        "https://pod.example/statistics-escape/events/test/"
      ),
    /not allowed/
  );
});

test("event source leaf ACL grants worker full access and authenticated append only", async () => {
  const writes = [];
  await reconcileEventSourceAcl(
    [
      {
        id: "test",
        url: "https://pod.example/statistics/events/catalog-instances/test/downloads/",
      },
    ],
    async (url, options) => {
      writes.push({ url, body: options.body });
      return response();
    },
    "https://pod.example/worker/profile#me"
  );
  assert.equal(writes.length, 1);
  const workerRule = writes[0].body
    .split("<#worker>")[1]
    .split("<#authenticatedAppend>")[0];
  const appendRule = writes[0].body.split("<#authenticatedAppend>")[1];
  assert.match(workerRule, /acl:mode acl:Read, acl:Append, acl:Write, acl:Control/);
  assert.match(workerRule, /acl:default/);
  assert.match(appendRule, /acl:AuthenticatedAgent/);
  assert.match(appendRule, /acl:mode acl:Append/);
  assert.doesNotMatch(appendRule, /acl:default/);
});

test("opting out closes an existing legacy append ACL and tolerates no container", async () => {
  const puts = [];
  const worker = "https://pod.example/worker/profile#me";
  await reconcileStatisticsAcl(
    "https://pod.example/statistics/",
    async (url, options = {}) => {
      if (options.method === "HEAD") return response(200);
      puts.push({ url, body: options.body });
      return response();
    },
    worker,
    [],
    { includeLegacyDownloads: false }
  );
  const legacy = puts.find((write) =>
    write.url.endsWith("events/downloads/.acl")
  );
  assert.ok(legacy);
  assert.equal(legacy.body.includes("AuthenticatedAgent"), false);

  const absentPuts = [];
  await reconcileStatisticsAcl(
    "https://pod.example/statistics/",
    async (url, options = {}) => {
      if (options.method === "HEAD") return response(404);
      absentPuts.push(url);
      return response();
    },
    worker,
    [],
    { includeLegacyDownloads: false }
  );
  assert.equal(
    absentPuts.some((url) => url.endsWith("events/downloads/.acl")),
    false
  );

  await assert.rejects(
    reconcileStatisticsAcl(
      "https://pod.example/statistics/",
      async (_url, options = {}) =>
        options.method === "HEAD" ? response(403) : response(),
      worker,
      [],
      { includeLegacyDownloads: false }
    ),
    /could not be read \(403\)/
  );
});
