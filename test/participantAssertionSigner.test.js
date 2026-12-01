import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { signParticipantAssertion } from '../src/participantAssertionSigner.js';
const key = Buffer.alloc(32, 7);
const input = { verifiedWebId:'https://pod.example/profile/card#me', method:'POST', path:'/participants/google-health/authorize', body:{webId:'https://pod.example/profile/card#me'}, signingKey:key, now:1700000000000 };
test('signer produces worker-compatible HMAC headers', () => {
 const headers=signParticipantAssertion(input);
 const claim=JSON.parse(Buffer.from(headers['x-dataspace-assertion'],'base64url').toString());
 assert.equal(claim.webId,input.verifiedWebId);
 assert.equal(claim.expires,1700000020000);
 assert.equal(claim.path,input.path);
 assert.equal(createHmac('sha256',key).update(headers['x-dataspace-assertion']).digest('hex'),headers['x-dataspace-signature']);
});
test('signer fails closed without a server key or verified identity', () => {
 assert.throws(()=>signParticipantAssertion({...input, signingKey:Buffer.alloc(10)}));
 assert.throws(()=>signParticipantAssertion({...input, verifiedWebId:''}));
 assert.throws(()=>signParticipantAssertion({...input, body:{webId:'https://attacker.example/me'}}));
});
test('signer uses unique nonce per request', () => {
 const a=JSON.parse(Buffer.from(signParticipantAssertion(input)['x-dataspace-assertion'],'base64url'));
 const b=JSON.parse(Buffer.from(signParticipantAssertion(input)['x-dataspace-assertion'],'base64url'));
 assert.notEqual(a.nonce,b.nonce);
});
