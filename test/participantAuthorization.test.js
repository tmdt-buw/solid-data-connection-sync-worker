import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createParticipantAuthorization, assertionBody } from "../src/participantAuthorization.js";
const key = Buffer.alloc(32, 9), webId = "https://pod.example/alice/profile/card#me";
function call(middleware, { body = { webId }, actor = webId, corrupt = false, nonce = "a".repeat(32), expires = 110000 } = {}) {
  const raw = Buffer.from(JSON.stringify({ webId: actor, method: "POST", path: "/participants", body: assertionBody(body), nonce, expires })).toString("base64url");
  const headers = { "x-dataspace-assertion": raw, "x-dataspace-signature": corrupt ? "0".repeat(64) : createHmac("sha256", key).update(raw).digest("hex") };
  let status = 200, passed = false;
  middleware({ method: "POST", originalUrl: "/participants", body, get: k => headers[k] },
    { status: s => { status = s; return { json() {} }; } }, () => { passed = true; });
  return { status, passed };
}
test("only signed own-WebID requests pass; tampering, expiry and replay fail", () => {
  const middleware = createParticipantAuthorization({ readKey: () => key, now: () => 100000 });
  assert.deepEqual(call(middleware), { status: 200, passed: true });
  assert.equal(call(middleware).status, 401);
  assert.equal(call(middleware, { corrupt: true }).status, 401);
  assert.equal(call(middleware, { expires: null }).status, 401);
  assert.equal(call(middleware, { nonce: "b".repeat(32), body: { webId: "https://pod.example/bob/profile/card#me" } }).status, 403);
});

test("empty GET bodies use the same canonical value as the gateway", () => {
  assert.equal(assertionBody(undefined), assertionBody({}));
});
