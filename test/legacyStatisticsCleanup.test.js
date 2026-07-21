import test from "node:test";
import assert from "node:assert/strict";
import {
  ACTIVE_STATISTICS_CONTAINER_URL,
  LEGACY_STATISTICS_CONTAINER_URL,
  buildLegacyStatisticsCleanupPlan,
  parseLegacyCleanupArgs,
  runLegacyStatisticsCleanup,
  validateLegacyCleanupRuntime,
} from "../src/legacyStatisticsCleanup.js";

const validRuntime = {
  activeStatisticsBaseUrl: ACTIVE_STATISTICS_CONTAINER_URL,
  workerWebId: "https://solid-community-server.tmdt.info/worker/profile/card#me",
  workerOidcIssuer: "https://solid-community-server.tmdt.info/",
  workerClientId: "credential-id",
  workerClientSecret: "credential-secret",
};

const turtleResponse = (url, body, status = 200) => {
  const response = new Response(status === 204 ? null : body, {
    status,
    headers: { "Content-Type": "text/turtle" },
  });
  Object.defineProperty(response, "url", { value: url });
  return response;
};

const containerTurtle = (container, children = []) => `
@prefix ldp: <http://www.w3.org/ns/ldp#> .
<${container}> a ldp:BasicContainer${
  children.length ? ` ; ldp:contains ${children.map((url) => `<${url}>`).join(", ")}` : ""
} .
`;

test("cleanup target and active replacement are immutable production URLs", () => {
  assert.equal(
    LEGACY_STATISTICS_CONTAINER_URL,
    "https://solid-community-server.tmdt.info/solidtestpod/statistics-local/"
  );
  assert.equal(
    ACTIVE_STATISTICS_CONTAINER_URL,
    "https://solid-community-server.tmdt.info/solidtestpod/statistics/"
  );
});

test("runtime validation requires the active statistics root and existing service identity", () => {
  assert.doesNotThrow(() => validateLegacyCleanupRuntime(validRuntime));
  assert.throws(
    () =>
      validateLegacyCleanupRuntime({
        ...validRuntime,
        activeStatisticsBaseUrl: LEGACY_STATISTICS_CONTAINER_URL,
      }),
    /STATISTICS_POD_BASE_URL must be exactly/
  );
  assert.throws(
    () => validateLegacyCleanupRuntime({ ...validRuntime, workerClientSecret: "" }),
    /all worker OIDC service credentials are required/
  );
});

test("argument parsing defaults to dry run and requires only fixed switches", () => {
  assert.deepEqual(parseLegacyCleanupArgs([]), {
    execute: false,
    confirmation: "",
    help: false,
  });
  assert.deepEqual(
    parseLegacyCleanupArgs([
      "--execute",
      `--confirm=${LEGACY_STATISTICS_CONTAINER_URL}`,
    ]),
    {
      execute: true,
      confirmation: LEGACY_STATISTICS_CONTAINER_URL,
      help: false,
    }
  );
  assert.throws(() => parseLegacyCleanupArgs(["--target=https://other.example/"]), /Unknown/);
  assert.throws(() => parseLegacyCleanupArgs(["--execute", "--dry-run"]), /cannot be combined/);
});

test("dry run recursively plans children before containers and never deletes", async () => {
  const nested = `${LEGACY_STATISTICS_CONTAINER_URL}events/`;
  const state = `${LEGACY_STATISTICS_CONTAINER_URL}state.json`;
  const event = `${nested}event.ttl`;
  const requests = [];
  const fetch = async (url, options = {}) => {
    requests.push({ url, method: options.method || "GET", redirect: options.redirect });
    if (url === LEGACY_STATISTICS_CONTAINER_URL) {
      return turtleResponse(url, containerTurtle(url, [nested, state]));
    }
    if (url === nested) return turtleResponse(url, containerTurtle(url, [event]));
    throw new Error(`Unexpected request: ${url}`);
  };

  const result = await runLegacyStatisticsCleanup({ fetch, runtime: validRuntime });

  assert.equal(result.mode, "dry-run");
  assert.deepEqual(result.plan.entries, [
    { kind: "resource", url: event },
    { kind: "container", url: nested },
    { kind: "resource", url: state },
    { kind: "container", url: LEGACY_STATISTICS_CONTAINER_URL },
  ]);
  assert.equal(requests.some(({ method }) => method === "DELETE"), false);
  assert.equal(requests.every(({ redirect }) => redirect === "manual"), true);
});

test("execute requires an exact URL confirmation before any network request", async () => {
  let called = false;
  await assert.rejects(
    runLegacyStatisticsCleanup({
      fetch: async () => {
        called = true;
      },
      execute: true,
      confirmation: LEGACY_STATISTICS_CONTAINER_URL.slice(0, -1),
      runtime: validRuntime,
    }),
    /Execution requires --confirm=/
  );
  assert.equal(called, false);
});

test("execute deletes bottom-up with the exact confirmed target", async () => {
  const nested = `${LEGACY_STATISTICS_CONTAINER_URL}events/`;
  const event = `${nested}event.ttl`;
  const deletes = [];
  const fetch = async (url, options = {}) => {
    if ((options.method || "GET") === "GET") {
      if (url === LEGACY_STATISTICS_CONTAINER_URL) {
        return turtleResponse(url, containerTurtle(url, [nested]));
      }
      if (url === nested) return turtleResponse(url, containerTurtle(url, [event]));
    }
    if (options.method === "DELETE") {
      deletes.push(url);
      return turtleResponse(url, "", 204);
    }
    throw new Error(`Unexpected request: ${options.method} ${url}`);
  };

  const result = await runLegacyStatisticsCleanup({
    fetch,
    execute: true,
    confirmation: LEGACY_STATISTICS_CONTAINER_URL,
    runtime: validRuntime,
  });

  assert.deepEqual(deletes, [event, nested, LEGACY_STATISTICS_CONTAINER_URL]);
  assert.deepEqual(
    { deleted: result.deleted, alreadyMissing: result.alreadyMissing },
    { deleted: 3, alreadyMissing: 0 }
  );
});

test("unsafe, nested, or access-control references abort before deletion", async () => {
  for (const child of [
    "https://evil.example/resource.ttl",
    `${LEGACY_STATISTICS_CONTAINER_URL}nested/not-direct.ttl`,
    `${LEGACY_STATISTICS_CONTAINER_URL}.acl`,
  ]) {
    let deleted = false;
    const fetch = async (url, options = {}) => {
      if (options.method === "DELETE") deleted = true;
      return turtleResponse(
        url,
        containerTurtle(LEGACY_STATISTICS_CONTAINER_URL, [child])
      );
    };
    await assert.rejects(
      runLegacyStatisticsCleanup({
        fetch,
        execute: true,
        confirmation: LEGACY_STATISTICS_CONTAINER_URL,
        runtime: validRuntime,
      }),
      /escapes|not a direct child|never deleted directly/
    );
    assert.equal(deleted, false);
  }
});

test("a missing legacy root is an idempotent empty plan", async () => {
  const fetch = async (url) => turtleResponse(url, "Not found", 404);
  const plan = await buildLegacyStatisticsCleanupPlan(fetch);
  assert.deepEqual(plan, {
    target: LEGACY_STATISTICS_CONTAINER_URL,
    exists: false,
    entries: [],
  });
});
