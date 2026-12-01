import test from 'node:test';
import assert from 'node:assert/strict';
import { localGoogleOAuthPreviewEnabled, isLocalGoogleOAuthPreviewWrite } from '../src/googleHealthLocalPreview.js';
import { registerGoogleHealthRoutes } from '../src/googleHealthRoutes.js';

const config = (readOnly, preview, managed = 'false') => ({
  WORKER_READ_ONLY: readOnly, GOOGLE_HEALTH_LOCAL_OAUTH_PREVIEW: preview,
  GOOGLE_HEALTH_MANAGED_ENABLED: managed,
});

test('local OAuth preview is opt-in and requires read-only with managed imports disabled', () => {
  assert.equal(localGoogleOAuthPreviewEnabled(config('true', 'true')), true);
  for (const c of [config('false','true'), config('true','false'), config('false','false'), config('true','true','true'), {}]) {
    assert.equal(localGoogleOAuthPreviewEnabled(c), false);
  }
});

test('read-only bypass is limited to the exact authorization POST', () => {
  const permitted = {method: 'POST', path: '/participants/google-health/authorize'};
  assert.equal(isLocalGoogleOAuthPreviewWrite(permitted, true), true);
  assert.equal(isLocalGoogleOAuthPreviewWrite(permitted, false), false);
  for (const req of [
    {method:'POST',path:'/participants/google-health/disconnect'},
    {method:'POST',path:'/participants/google-health/activate'},
    {method:'POST',path:'/participants'},
    {method:'POST',path:'/participants/google-health/authorize/'},
    {method:'PUT',path:'/participants/google-health/authorize'},
  ]) assert.equal(isLocalGoogleOAuthPreviewWrite(req,true),false);
});

test('preview can register OAuth routes but still requires signed participant WebID', () => {
  const routes=new Map();
  const app={post(path,handler){routes.set('POST '+path,handler)},get(path,handler){routes.set('GET '+path,handler)}};
  const fakeStore={begin(){throw Error('must not call store for anonymous requests')}};
  registerGoogleHealthRoutes(app,{
    clientId:'test-client',redirectUri:'https://preview.example/google-health/callback',
    readOnly:false,authorizationStore:fakeStore,
  });
  const handler=routes.get('POST /participants/google-health/authorize');
  assert.equal(typeof handler,'function');
  let status=0,body;
  const res={set(){return this},status(code){status=code;return this},json(value){body=value;return this}};
  handler({body:{webId:'https://pod.example/alice/profile/card#me'}},res);
  assert.equal(status,401);
  assert.deepEqual(body,{error:'Verified Solid login required.'});
  assert.ok(routes.has('GET /google-health/callback'));
});
