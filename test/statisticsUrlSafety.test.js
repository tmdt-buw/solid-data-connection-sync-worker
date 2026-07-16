import test from "node:test";
import assert from "node:assert/strict";
import {
  isSafeStatisticsHttpUrl,
  isStatisticsUrlWithinBase,
  normalizeSafeStatisticsContainerUrl,
} from "../src/statisticsUrlSafety.js";

test("statistics URL safety allows public decentralized HTTPS targets", () => {
  assert.equal(isSafeStatisticsHttpUrl("https://solid.example.org/pod/profile#me"), true);
  assert.equal(isSafeStatisticsHttpUrl("https://8.8.8.8/resource"), true);
  assert.equal(
    isSafeStatisticsHttpUrl("https://[2606:4700:4700::1111]/resource"),
    true
  );
  assert.equal(
    isSafeStatisticsHttpUrl(
      "https://registry.example.org/project/member-https%253A%2F%2Fpod.example%2Falice%2Fprofile%2Fcard%23me"
    ),
    true
  );
});

test("statistics URL safety rejects plaintext, credentials, and internal targets", () => {
  for (const unsafe of [
    "http://solid.example.org/pod/profile#me",
    "https://user:secret@solid.example.org/pod/",
    "https://localhost/resource",
    "https://service.internal/resource",
    "https://pod.local/resource",
    "https://127.0.0.1/resource",
    "https://10.0.0.1/resource",
    "https://169.254.169.254/latest/meta-data/",
    "https://192.168.1.4/resource",
    "https://[::1]/resource",
    "https://[fc00::1]/resource",
    "https://[fe80::1]/resource",
    "https://[2001:db8::1]/resource",
  ]) {
    assert.equal(isSafeStatisticsHttpUrl(unsafe), false, unsafe);
  }
});

test("statistics containment prevents origin and Pod path escapes", () => {
  const root = "https://solid.example.org/alice/";
  assert.equal(
    isStatisticsUrlWithinBase("https://solid.example.org/alice/catalog/ds/a.ttl#it", root),
    true
  );
  assert.equal(
    isStatisticsUrlWithinBase("https://solid.example.org/bob/catalog/ds/a.ttl#it", root),
    false
  );
  assert.equal(
    isStatisticsUrlWithinBase("https://external.example.org/alice/catalog/ds/a.ttl#it", root),
    false
  );
  assert.equal(
    isStatisticsUrlWithinBase(
      "https://solid.example.org/alice/catalog/ds/a.ttl?token=secret#it",
      root
    ),
    false
  );
  assert.equal(
    isStatisticsUrlWithinBase(
      "https://solid.example.org/alice/catalog/%252e%252e/private.ttl",
      root
    ),
    false
  );
  assert.equal(
    isStatisticsUrlWithinBase(
      "https://solid.example.org/alice/catalog/%252e%252e%252fprivate.ttl",
      root
    ),
    false
  );
  assert.equal(normalizeSafeStatisticsContainerUrl(`${root}?token=secret`), null);
  assert.equal(normalizeSafeStatisticsContainerUrl(`${root}#storage`), null);
});
