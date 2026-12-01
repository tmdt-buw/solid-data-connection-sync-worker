// This is a framework-neutral callback handler, not an exposed HTTP route.
// The caller MUST authenticate the request independently and pass its WebID.
export async function completeGoogleHealthCallback({
  store, ownerWebId, query, clientSecret, fetcher, now,
}) {
  if (typeof ownerWebId !== 'string' || !ownerWebId.startsWith('https://')) {
    throw new Error('Google OAuth callback requires an authenticated owner.');
  }
  const params = query instanceof URLSearchParams ? query : new URLSearchParams(query);
  if (params.has('error')) throw new Error('Google OAuth authorization declined.');
  if (params.getAll('state').length !== 1 || params.getAll('code').length !== 1) {
    throw new Error('Invalid Google OAuth callback parameters.');
  }
  const result = await store.complete({
    state: params.get('state'), code: params.get('code'),
    expectedOwnerWebId: ownerWebId, clientSecret, fetcher, now,
  });
  return { connected: result.connected };
}
