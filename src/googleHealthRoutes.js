// Google authorization HTTP adapter. The public redirect is bound to the browser
// that initiated the verified /participants request, not to an untrusted WebID query.
import { config } from './config.js';
import { randomBytes, createHash } from 'node:crypto';
import { GoogleHealthAuthorizationStore } from './googleHealthAuthorizationStore.js';

const COOKIE = '__Host-google-health-oauth';
const isNonce = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const hashNonce = value => createHash('sha256').update(value).digest('hex');

export function registerGoogleHealthRoutes(app, {
  dbFile, clientId, clientSecret, redirectUri, readOnly = false,
  authorizationStore, fetcher = fetch,
} = {}) {
  if (!clientId || !redirectUri || readOnly) return null; // fail closed when not configured
  const redirect = new URL(redirectUri);
  const localHttp = redirect.protocol === 'http:' && redirect.hostname === 'localhost' && redirect.port === '8088';
  const validHttps = redirect.protocol === 'https:';
  if ((!validHttps && !localHttp) || redirect.username || redirect.password ||
      redirect.pathname !== '/google-health/callback' || redirect.search || redirect.hash) {
    throw new Error('Google Health callback requires HTTPS (or localhost:8088 for local development).');
  }
  // The OAuth window is opened by a user gesture and is script-closable.
  // No opener, external redirect, token, or OAuth state is needed by the app.
  const finish = (res, success) => {
    const scriptNonce = randomBytes(24).toString('base64url');
    res.set('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${scriptNonce}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`);
    const message = success ? 'Google Health connected.' : 'Google authorization was not completed.';
    return res.status(success ? 200 : 400).type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Google Health</title></head><body><p>${message}</p><p>Returning to City Tours. If this window does not close automatically, close it to return to the app.</p><button id="close" type="button">Close</button><script nonce="${scriptNonce}">try { history.replaceState(null, '', '/google-health/callback'); } catch {} document.getElementById('close').addEventListener('click', () => window.close()); window.close();</script></body></html>`);
  };
  const store = authorizationStore ?? new GoogleHealthAuthorizationStore(dbFile);
  const cookie = `${COOKIE}=`;
  const secureCookie = (nonce, seconds = 600) => `${cookie}${nonce}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`;
  const preventCache = (res) => { res.set('Cache-Control', 'no-store'); res.set('Referrer-Policy', 'no-referrer'); res.set('X-Content-Type-Options', 'nosniff'); };
  // These routes MUST be registered after the /participants assertion middleware.
  app.post('/participants/google-health/authorize', (req, res) => {
    preventCache(res);
    if (!req.authenticatedWebId || req.body?.webId !== req.authenticatedWebId) return res.status(401).json({ error: 'Verified Solid login required.' });
    try {
      const nonce = randomBytes(32).toString('base64url');
      const result = store.begin({ ownerWebId: req.authenticatedWebId, clientId, redirectUri, browserNonceHash: hashNonce(nonce) });
      res.set('Set-Cookie', secureCookie(nonce));
      return res.json({ authorizationUrl: result.authorizationUrl, attemptId: result.attemptId });
    } catch { return res.status(400).json({ error: 'Google authorization could not be started.' }); }
  });
  app.get('/participants/google-health/status', (req, res) => {
    preventCache(res);
    if (!req.authenticatedWebId || req.query?.webId !== req.authenticatedWebId) return res.status(401).json({ error: 'Verified Solid login required.' });
    const connected = Boolean(store.read(req.authenticatedWebId));
    if (req.query?.attemptId !== undefined) {
      if (typeof req.query.attemptId !== 'string' || !/^[a-f0-9]{64}$/.test(req.query.attemptId)) return res.status(400).json({ error: 'Invalid authorization attempt.' });
      return res.json({ connected, attempt: store.attemptStatus(req.authenticatedWebId, req.query.attemptId) });
    }
    return res.json({ connected, namespace: config.connectionNamespace });
  });
  app.post('/participants/google-health/disconnect', (req, res) => {
    preventCache(res);
    if (!req.authenticatedWebId || req.body?.webId !== req.authenticatedWebId) return res.status(401).json({ error: 'Verified Solid login required.' });
    store.disconnect(req.authenticatedWebId);
    return res.json({ connected: false });
  });
  // This route is deliberately outside /participants; Google redirects with GET.
  app.get('/google-health/callback', async (req, res) => {
    preventCache(res);
    res.set('Set-Cookie', secureCookie('', 0));
    // TLS terminates at the gateway. The host-only Secure cookie, PKCE and state bind the callback.
    if (req.get('host')?.toLowerCase() !== redirect.host || (localHttp && req.protocol !== 'http')) return res.status(400).type('text/plain').send('Google authorization failed.');
    const rawCookie = String(req.get('cookie') || '');
    const values = rawCookie.split(';').map(s => s.trim()).filter(s => s.startsWith(cookie));
    const nonce = values.length === 1 ? values[0].slice(cookie.length) : null;
    if (!isNonce(nonce) || typeof req.query?.state !== 'string') return finish(res, false);
    if (typeof req.query?.code !== 'string' || req.query?.error) {
      try { store.cancelBound({ state: req.query.state, browserNonceHash: hashNonce(nonce) }); } catch { /* never change an unbound attempt */ }
      return finish(res, false);
    }
    try {
      await store.completeBound({ state: req.query.state, code: req.query.code, browserNonceHash: hashNonce(nonce), clientSecret, fetcher });
      return finish(res, true);
    } catch { return finish(res, false); }
  });
  return store;
}
