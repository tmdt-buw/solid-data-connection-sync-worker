import test from 'node:test';
import assert from 'node:assert/strict';
import { googleHealthDataType, readGoogleHealthRollups } from '../src/googleHealthApi.js';
import { GOOGLE_HEALTH_READ_SCOPES, createGoogleHealthAuthorization, verifyGoogleHealthOAuthState, exchangeGoogleHealthCode, refreshGoogleHealthToken } from '../src/googleHealthOAuth.js';

const fakeResponse = body => ({ ok: true, headers: {get: () => null}, text: async () => JSON.stringify(body) });

test('provider maps only three approved Google Health data types', () => {
  assert.equal(googleHealthDataType('steps'), 'steps');
  assert.equal(googleHealthDataType('calories'), 'total-calories');
  assert.equal(googleHealthDataType('heartRate'), 'heart-rate');
  assert.throws(() => googleHealthDataType('sleep'));
});

test('data point transport sends a bearer token only to fixed origin and paginates', async () => {
  const requests = [];
  const result = await readGoogleHealthRollups({ metric: 'steps', accessToken: 'TEST_TOKEN', startTime: '2026-10-27T00:00:00Z', endTime: '2026-10-28T00:00:00Z', fetcher: async (url, options) => {
    requests.push({url, options});
    return fakeResponse(requests.length === 1 ? {rollupDataPoints: [{steps: {count: '12'}}], nextPageToken: 'next'} : {rollupDataPoints: [{steps: {count: '20'}}]});
  }});
  assert.equal(result.length, 2);
  assert.equal(requests.length, 2);
  assert.equal(JSON.parse(requests[1].options.body).pageToken, 'next');
  assert.equal(new URL(requests[0].url).origin, 'https://health.googleapis.com');
  assert.equal(new URL(requests[0].url).pathname, '/v4/users/me/dataTypes/steps/dataPoints:rollUp');
  assert.equal(JSON.parse(requests[0].options.body).windowSize, '300s');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer TEST_TOKEN');
  assert.equal(requests[0].options.redirect, 'error');
});

test('data point transport rejects malformed data and pagination loops', async () => {
  const args = {metric: 'steps', accessToken: 'TOKEN', startTime: '2026-10-27T00:00:00Z', endTime: '2026-10-28T00:00:00Z'};
  await assert.rejects(readGoogleHealthRollups({...args, fetcher: async () => fakeResponse({rollupDataPoints: {}})}), /data points/);
  await assert.rejects(readGoogleHealthRollups({...args, fetcher: async () => fakeResponse({rollupDataPoints: [], nextPageToken:'loop'})}), /pagination token/);
  await assert.rejects(readGoogleHealthRollups({...args, endTime: '2026-11-30T00:00:00Z'}), /time window/);
});

test('Google OAuth authorization uses PKCE, offline access and unguessable state', () => {
  const scopes = GOOGLE_HEALTH_READ_SCOPES;
  const a = createGoogleHealthAuthorization({clientId: 'example-client', redirectUri: 'https://example.org/callback', scopes});
  const b = createGoogleHealthAuthorization({clientId: 'example-client', redirectUri: 'https://example.org/callback', scopes});
  const u = new URL(a.authorizationUrl);
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.notEqual(a.state, b.state);
  assert.notEqual(a.verifier, b.verifier);
  assert.ok(verifyGoogleHealthOAuthState(a.state, a.state));
  assert.equal(verifyGoogleHealthOAuthState(a.state, b.state), false);
  assert.throws(() => createGoogleHealthAuthorization({clientId:'x', redirectUri:'http://evil.example/callback', scopes}));
});

test('OAuth code exchange and refresh never expose tokens in error strings', async () => {
  const calls = [];
  const fetcher = async (url, options) => { calls.push({url,options}); return fakeResponse({access_token:'REDACTED',expires_in:3600, refresh_token:'REFRESH'}); };
  const first = await exchangeGoogleHealthCode({code:'CODE',verifier:'VERIFIER',clientId:'CLIENT',clientSecret:'SECRET',redirectUri:'https://example.org/callback',fetcher});
  assert.equal(first.refresh_token,'REFRESH');
  const next = await refreshGoogleHealthToken({refreshToken:'REFRESH',clientId:'CLIENT',clientSecret:'SECRET',fetcher});
  assert.equal(next.access_token,'REDACTED');
  assert.equal(new URLSearchParams(calls[1].options.body).get('grant_type'), 'refresh_token');
  await assert.rejects(refreshGoogleHealthToken({refreshToken:'PRIVATE',clientId:'CLIENT',fetcher: async () => ({ok:false,status:401})}), e => !e.message.includes('PRIVATE'));
});
