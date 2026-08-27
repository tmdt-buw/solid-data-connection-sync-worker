import test from "node:test";
import assert from "node:assert/strict";
import {
  config,
  normalizeRelativeResourcePath,
  parseStatisticsEventSources,
  resolveEnvironmentalRegistries,
} from "../src/config.js";

test("environmental anonymity threshold cannot be configured below three", async () => {
  assert.equal(config.environmentalScenario.minDonorsPerRoute >= 3, true);
  const previous = process.env.ENVIRONMENTAL_SCENARIO_MIN_DONORS_PER_ROUTE;
  process.env.ENVIRONMENTAL_SCENARIO_MIN_DONORS_PER_ROUTE = "1";
  try {
    const reloaded = await import(`../src/config.js?minimum-k=${Date.now()}`);
    assert.equal(reloaded.config.environmentalScenario.minDonorsPerRoute, 3);
  } finally {
    if (previous === undefined) {
      delete process.env.ENVIRONMENTAL_SCENARIO_MIN_DONORS_PER_ROUTE;
    } else {
      process.env.ENVIRONMENTAL_SCENARIO_MIN_DONORS_PER_ROUTE = previous;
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
