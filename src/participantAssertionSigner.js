// Server-side only. Never import from a browser bundle or expose signingKey.
import { createHash, createHmac, randomBytes } from 'node:crypto';

export function signParticipantAssertion({ verifiedWebId, method, path, body = {}, signingKey, now = Date.now() }) {
  if (typeof verifiedWebId !== 'string' || !/^https:\/\/[^\s]+$/.test(verifiedWebId)) throw new Error('Verified Solid WebID required.');
  if (!Buffer.isBuffer(signingKey) || signingKey.length < 32) throw new Error('Server-side signing key must be at least 32 bytes.');
  if (!['GET', 'POST', 'DELETE'].includes(method) || typeof path !== 'string' || !path.startsWith('/participants/') || path.includes('#')) throw new Error('Invalid participant route.');
  if (typeof body !== 'object' || !body || Array.isArray(body)) throw new Error('Invalid JSON request body.');
  if (body.webId != null && body.webId !== verifiedWebId) throw new Error('WebID mismatch.');
  const claim = {
    webId: verifiedWebId,
    nonce: randomBytes(16).toString('hex'),
    expires: now + 20_000,
    method,
    path,
    body: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
  };
  const assertion = Buffer.from(JSON.stringify(claim)).toString('base64url');
  const signature = createHmac('sha256', signingKey).update(assertion).digest('hex');
  return { 'x-dataspace-assertion': assertion, 'x-dataspace-signature': signature };
}
