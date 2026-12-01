import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoogleHealthAuthorizationStore } from '../src/googleHealthAuthorizationStore.js';
import { completeGoogleHealthCallback } from '../src/googleHealthCallback.js';

const start = '2026-10-28T10:00:00Z';
const end = '2026-10-28T10:05:00Z';
const owner = 'https://pod.example/alice/profile/card#me';
test('OAuth callback requires authenticated matching WebID and is replay-protected', async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gh2c-'));
  const old=process.env.WORKER_DB_SECRET;
  process.env.WORKER_DB_SECRET='0123456789abcdef0123456789abcdef0123456789abcdef';
  try {
    const store=new GoogleHealthAuthorizationStore(path.join(dir,'oauth.sqlite'));
    const make=()=>store.begin({ownerWebId:owner,clientId:'test-client',redirectUri:'https://worker.example/callback'});
    const response=async()=>({ok:true,text:async()=>JSON.stringify({access_token:'ACCESS',refresh_token:'REFRESH',expires_in:3600})});
    const first=make();
    await assert.rejects(completeGoogleHealthCallback({store,ownerWebId:'https://pod.example/bob/profile/card#me',query:{state:first.state,code:'code'},fetcher:response}),/owner mismatch/);
    assert.equal(store.read(owner),null);
    const second=make();
    assert.deepEqual(await completeGoogleHealthCallback({store,ownerWebId:owner,query:{state:second.state,code:'code'},fetcher:response}),{connected:true});
    await assert.rejects(completeGoogleHealthCallback({store,ownerWebId:owner,query:{state:second.state,code:'code'},fetcher:response}),/already used/);
    assert.equal(store.read(owner).refreshToken,'REFRESH');
    store.close();
  } finally {
    if(old===undefined) delete process.env.WORKER_DB_SECRET; else process.env.WORKER_DB_SECRET=old;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});
