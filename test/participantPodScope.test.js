import test from "node:test";
import assert from "node:assert/strict";
import { scopedParticipantFetch } from "../src/solidConnections.js";
test("participant fetch cannot cross Pod boundaries or follow a redirect", async () => {
  const calls = []; const fetch = scopedParticipantFetch("https://pod.example/alice/profile/card#me", async (...args) => { calls.push(args); return {}; });
  await fetch("https://pod.example/alice/private/data.json", { method: "PUT", redirect: "follow" });
  assert.equal(calls[0][1].redirect, "error");
  for (const target of ["https://pod.example/bob/data.json", "https://other.example/alice/data.json", "https://pod.example/alice/%252e%252e/bob/data.json"])
    assert.throws(() => fetch(target, { method: "PUT" }));
  assert.equal(calls.length, 1);
});
