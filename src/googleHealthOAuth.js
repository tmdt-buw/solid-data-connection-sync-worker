import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const MAX_RESPONSE = 65536;
export const GOOGLE_HEALTH_READ_SCOPES = Object.freeze([
  'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly',
  'https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly',
]);

export function createGoogleHealthAuthorization({ clientId, redirectUri, scopes }) {
  if (typeof clientId !== 'string' || !clientId.trim() || /[\r\n]/.test(clientId)) throw new Error('Invalid OAuth client ID.');
  const redirect = new URL(redirectUri);
  if ((redirect.protocol !== 'https:' && !(redirect.protocol === 'http:' && redirect.hostname === 'localhost')) || redirect.username || redirect.password || redirect.hash) throw new Error('Invalid OAuth redirect URI.');
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.some(s => typeof s !== 'string' || !GOOGLE_HEALTH_READ_SCOPES.includes(s))) throw new Error('Invalid OAuth scopes.');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(24).toString('base64url');
  const url = new URL(AUTH_URL);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirect.href);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', scopes.join(' '));
  url.searchParams.set('access_type', 'offline');
  url.searchParams.set('prompt', 'consent');
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  return { authorizationUrl: url.href, state, verifier };
}

export function verifyGoogleHealthOAuthState(expected, received) {
  if (typeof expected !== 'string' || typeof received !== 'string' || !expected || expected.length !== received.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(received));
}

async function tokenRequest(params, fetcher, signal) {
  const response = await fetcher(TOKEN_URL, {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
  });
  if (!response.ok) throw new Error(`Google OAuth token request failed (HTTP ${response.status}).`);
  const raw = await response.text();
  if (Buffer.byteLength(raw) > MAX_RESPONSE) throw new Error('Google OAuth token response too large.');
  let token;
  try { token = JSON.parse(raw); } catch { throw new Error('Invalid Google OAuth token response.'); }
  if (!token || typeof token.access_token !== 'string' || !token.access_token || !Number.isFinite(token.expires_in) || token.expires_in <= 0) throw new Error('Incomplete Google OAuth token response.');
  return token;
}

export async function exchangeGoogleHealthCode({ code, verifier, clientId, clientSecret, redirectUri, fetcher = fetch, signal }) {
  if (!code || !verifier || !clientId || !redirectUri) throw new Error('Incomplete Google OAuth authorization code request.');
  return tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}), redirect_uri: redirectUri }, fetcher, signal);
}

export async function refreshGoogleHealthToken({ refreshToken, clientId, clientSecret, fetcher = fetch, signal }) {
  if (!refreshToken || !clientId) throw new Error('Incomplete Google OAuth refresh request.');
  return tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}) }, fetcher, signal);
}
