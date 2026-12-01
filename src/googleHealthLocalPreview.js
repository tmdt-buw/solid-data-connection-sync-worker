// Restricted local OAuth preview. This does NOT enable imports or scheduler writes.
// The authorization endpoint still requires the existing signed participant assertion.
export function localGoogleOAuthPreviewEnabled(env = process.env) {
  return env.WORKER_READ_ONLY === 'true' &&
    env.GOOGLE_HEALTH_LOCAL_OAUTH_PREVIEW === 'true' &&
    env.GOOGLE_HEALTH_MANAGED_ENABLED !== 'true';
}

export function isLocalGoogleOAuthPreviewWrite(req, enabled) {
  return enabled === true && req.method === 'POST' &&
    req.path === '/participants/google-health/authorize';
}
