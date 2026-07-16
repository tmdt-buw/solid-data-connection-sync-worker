import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeRelativeResourcePath,
  parseStatisticsEventSources,
} from "../src/config.js";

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
