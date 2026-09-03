import test from "node:test";
import assert from "node:assert/strict";
import {
  config,
  normalizeRelativeResourcePath,
  parseStatisticsEventSources,
  resolveEnvironmentalRegistries,
} from "../src/config.js";

test("environmental aggregation threshold defaults to one and cannot go below it", async () => {
  assert.equal(config.environmentalScenario.minDonorsPerRoute, 1);
  const previous = process.env.ENVIRONMENTAL_SCENARIO_MIN_DONORS_PER_ROUTE;
  process.env.ENVIRONMENTAL_SCENARIO_MIN_DONORS_PER_ROUTE = "0";
  try {
    const reloaded = await import(`../src/config.js?minimum-k=${Date.now()}`);
    assert.equal(reloaded.config.environmentalScenario.minDonorsPerRoute, 1);

    process.env.ENVIRONMENTAL_SCENARIO_MIN_DONORS_PER_ROUTE = "1";
    const configured = await import(`../src/config.js?configured-k=${Date.now()}`);
    assert.equal(configured.config.environmentalScenario.minDonorsPerRoute, 1);
  } finally {
    if (previous === undefined) {
      delete process.env.ENVIRONMENTAL_SCENARIO_MIN_DONORS_PER_ROUTE;
    } else {
      process.env.ENVIRONMENTAL_SCENARIO_MIN_DONORS_PER_ROUTE = previous;
    }
  }
});

test("environmental discovery work budgets accept safe values and reject oversized ones", async () => {
  const names = [
    "ENVIRONMENTAL_SCENARIO_MAX_REGISTRIES_PER_POLL",
    "ENVIRONMENTAL_SCENARIO_MAX_REGISTRY_ENTRIES_PER_POLL",
    "ENVIRONMENTAL_SCENARIO_MAX_REGISTRY_MEMBERS_PER_POLL",
    "ENVIRONMENTAL_SCENARIO_DISCOVERY_TIMEOUT_MS",
  ];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  try {
    process.env.ENVIRONMENTAL_SCENARIO_MAX_REGISTRIES_PER_POLL = "999";
    process.env.ENVIRONMENTAL_SCENARIO_MAX_REGISTRY_ENTRIES_PER_POLL = "9999";
    process.env.ENVIRONMENTAL_SCENARIO_MAX_REGISTRY_MEMBERS_PER_POLL = "9999";
    process.env.ENVIRONMENTAL_SCENARIO_DISCOVERY_TIMEOUT_MS = "999999";
    const oversized = await import(
      `../src/config.js?oversized-discovery=${Date.now()}-${Math.random()}`
    );
    assert.deepEqual(
      {
        registries: oversized.config.environmentalScenario.maxRegistriesPerPoll,
        entries: oversized.config.environmentalScenario.maxRegistryEntriesPerPoll,
        members: oversized.config.environmentalScenario.maxRegistryMembersPerPoll,
        timeout: oversized.config.environmentalScenario.discoveryTimeoutMs,
      },
      { registries: 8, entries: 64, members: 32, timeout: 25_000 }
    );

    process.env.ENVIRONMENTAL_SCENARIO_MAX_REGISTRIES_PER_POLL = "2";
    process.env.ENVIRONMENTAL_SCENARIO_MAX_REGISTRY_ENTRIES_PER_POLL = "4";
    process.env.ENVIRONMENTAL_SCENARIO_MAX_REGISTRY_MEMBERS_PER_POLL = "3";
    process.env.ENVIRONMENTAL_SCENARIO_DISCOVERY_TIMEOUT_MS = "5000";
    const configured = await import(
      `../src/config.js?configured-discovery=${Date.now()}-${Math.random()}`
    );
    assert.deepEqual(
      {
        registries: configured.config.environmentalScenario.maxRegistriesPerPoll,
        entries: configured.config.environmentalScenario.maxRegistryEntriesPerPoll,
        members: configured.config.environmentalScenario.maxRegistryMembersPerPoll,
        timeout: configured.config.environmentalScenario.discoveryTimeoutMs,
      },
      { registries: 2, entries: 4, members: 3, timeout: 5000 }
    );
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("statistics activity path accepts only safe relative resource segments", () => {
  assert.equal(
    normalizeRelativeResourcePath("private/team/statistics/activity.ttl"),
    "private/team/statistics/activity.ttl"
  );
  for (const unsafe of [
    "../activity.ttl",
    "private/../activity.ttl",
    "private/%2e%2e/activity.ttl",
    "private/%2Factivity.ttl",
    "private/%5Cactivity.ttl",
    "/private/activity.ttl",
    "https://pod.example/activity.ttl",
    "private/activity.ttl?query=yes",
    "private/activity.ttl#fragment",
  ]) {
    assert.equal(normalizeRelativeResourcePath(unsafe), "", unsafe);
  }
});

test("statistics event sources use the documented id, label, url contract", () => {
  assert.deepEqual(
    parseStatisticsEventSources(
      JSON.stringify([
        {
          id: "test",
          label: "Test",
          url: "https://pod.example/statistics/events/catalog-instances/test/downloads",
        },
      ])
    ),
    {
      configured: true,
      valid: true,
      sources: [
        {
          id: "test",
          label: "Test",
          url: "https://pod.example/statistics/events/catalog-instances/test/downloads/",
        },
      ],
    }
  );
  assert.deepEqual(parseStatisticsEventSources(""), {
    configured: false,
    valid: true,
    sources: [],
  });
  assert.deepEqual(parseStatisticsEventSources("[]"), {
    configured: false,
    valid: true,
    sources: [],
  });
  for (const invalid of [
    "not-json",
    "{}",
    '[{"id":"one","url":""}]',
    '[{"id":"__proto__","label":"Unsafe","url":"https://pod.example/one/"}]',
    '[{"id":"legacy","label":"Reserved","url":"https://pod.example/one/"}]',
    '[{"id":"one","label":"One","url":"https://pod.example/one"},{"id":"two","label":"Two","url":"https://pod.example/one/"}]',
    '[{"id":"one","url":"https://pod.example/one/"},{"id":"one","url":"https://pod.example/two/"}]',
  ]) {
    assert.equal(parseStatisticsEventSources(invalid).valid, false, invalid);
  }
});

test("environmental registries fall back when the dedicated array is empty", () => {
  const statistics = [
    {
      id: "test2",
      label: "Test 2",
      url: "https://pod.example/registries/test2/",
    },
  ];
  assert.deepEqual(resolveEnvironmentalRegistries([], statistics), statistics);
  assert.deepEqual(
    resolveEnvironmentalRegistries(
      [
        {
          id: "dace",
          label: "DACE",
          url: "https://pod.example/registries/dace/",
        },
      ],
      statistics
    ),
    [
      {
        id: "dace",
        label: "DACE",
        url: "https://pod.example/registries/dace/",
      },
    ]
  );
});
