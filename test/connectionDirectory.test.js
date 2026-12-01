import test from "node:test";
import assert from "node:assert/strict";
import { getConnectionsContainerUrl, loadCustomConnections, loadHomeAssistantConnections } from "../src/solidConnections.js";

const owner = "https://pod.example/alice/profile/card#me";
const folder = getConnectionsContainerUrl(owner);
const prefixes = "@prefix ldp: <http://www.w3.org/ns/ldp#>. @prefix sdm: <https://w3id.org/solid-dataspace-manager#>.";
function turtle(url, data) {
  const response = new Response(data, { headers: { "content-type": "text/turtle; charset=utf-8" } });
  Object.defineProperty(response, "url", { value: url });
  return response;
}
test("a large mixed folder discovers only direct configuration files of the requested type", async () => {
  const segments = Array.from({ length: 6000 }, (_, i) => "<segment-" + i + ".ndjson>").join(", ");
  const listing = prefixes + "\n<> ldp:contains " + segments +
    ", <custom-one.ttl>, <homeassistant.ttl>, <other/custom-nested.ttl>, <../custom-outside.ttl>, <homeassistant-entities.ttl>.\n" +
    "<> ldp:contains <custom-one.ttl>. <other> ldp:contains <custom-unlisted.ttl>.";
  const files = {
    "custom-one.ttl": prefixes + " <#it> a sdm:CustomConnection; sdm:connectionId \"one\"; sdm:connectionEndpoint <https://api.example/data>.",
    "homeassistant.ttl": prefixes + " <#it> a sdm:HomeAssistantConnection; sdm:connectionId \"homeassistant\"."
  };
  for (const [load, file, id] of [
    [loadCustomConnections, "custom-one.ttl", "one"], [loadHomeAssistantConnections, "homeassistant.ttl", "homeassistant"]
  ]) {
    const reads = [];
    const items = await load(owner, async (url) => {
      reads.push(url);
      return turtle(url, url === folder ? listing : files[url.slice(folder.length)]);
    });
    assert.deepEqual(reads, [folder, folder + file]);
    assert.deepEqual(items.map(item => item.id), [id]);
  }
});
test("listing distinguishes a missing folder from unreadable or malformed data", async () => {
  assert.deepEqual(await loadCustomConnections(owner, async () => new Response(null, {status:404})), []);
  await assert.rejects(loadCustomConnections(owner, async () => new Response(null, {status:403})), {status:403});
  await assert.rejects(loadCustomConnections(owner, async () => turtle(folder, "broken turtle")));
  await assert.rejects(loadCustomConnections(owner, async () => new Response("html")), /Expected Turtle/);
});
