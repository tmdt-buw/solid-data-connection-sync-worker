import test from 'node:test';
import assert from 'node:assert/strict';
import { ImportStore } from '../src/managedImports.js';
import { ResourceMoves, validateMove } from '../src/resourceMoves.js';
import { SyncScheduler } from '../src/scheduler.js';
const owner = 'https://pod.example/alice/profile/card#me', source = 'https://pod.example/alice/public/weather/', target = 'https://pod.example/alice/public/renamed/';
const id = 'fixture-rename-00001';
function fixture() {
  const store = new ImportStore(':memory:');
  const definition = { id: 'climate', provider: 'udsp', ownerWebId: owner, targetBase: source, operators: [], enabled: false, activated: true, schedule: {kind:'interval',seconds:600}, credentials: 'unchanged encrypted credential', source: {} };
  store.db.prepare('INSERT INTO imports (id,definition,status) VALUES (?,?,?)').run(definition.id, JSON.stringify(definition), JSON.stringify({ status:'paused', lastSuccess:'retained' }));
  const scheduler = {inFlight:new Map()}, streams = { locks: new Map(), store: {list:()=>[],pending:()=>[],buffer:()=>({count:0})}, stopParticipant:async()=>{} }, imports = {store};
  const moves = new ResourceMoves({ imports, scheduler, streams }); store.resourceMoves = moves;
  return {store,definition,scheduler,streams,moves};
}
test('move gates survive a coordinator restart; only destination changes, paused stays paused', async () => {
  const f=fixture(); const before=f.store.db.prepare('SELECT status FROM imports').get().status;
  try {
    await f.moves.begin(owner,source,target,id); assert.equal(f.moves.blocked(owner),true);
    assert.throws(()=>f.store.update('climate',owner,{enabled:true}),/rename/);
    const resumed=new ResourceMoves({imports:{store:f.store},scheduler:f.scheduler,streams:f.streams});
    await resumed.begin(owner,source,target,id); resumed.commit(owner,id);
    assert.deepEqual({...f.store.get('climate'),targetBase:source,state:undefined,leaseUntil:undefined},{...f.definition,state:undefined,leaseUntil:undefined});
    assert.equal(f.store.get('climate').targetBase,target); assert.equal(f.store.db.prepare('SELECT status FROM imports').get().status,before);
    assert.equal(resumed.blocked(owner),true); resumed.finish(owner,id); assert.equal(resumed.blocked(owner),false);
    assert.equal((await resumed.begin(owner,source,target,id)).phase,'done'); resumed.commit(owner,id); resumed.finish(owner,id);
  } finally {f.store.close();}
});
test('busy writes and foreign identities never retarget definitions',async()=>{
 const f=fixture();try {
  f.scheduler.inFlight.set(owner,Promise.resolve()); await assert.rejects(f.moves.begin(owner,source,target,id),/running/); assert.equal(f.moves.blocked(owner),false);
  f.scheduler.inFlight.clear(); await f.moves.begin(owner,source,target,id);
  assert.throws(()=>f.moves.commit('https://pod.example/bob/profile/card#me',id),/not found/);
  assert.throws(()=>f.moves.finish(owner,id),/not been committed/);
  f.moves.cancel(owner,id); assert.equal(f.store.get('climate').targetBase,source);
 }finally{f.store.close();}
});
test('subfolders of managed targets and system folders cannot be moved',async()=>{
 const f=fixture();try {
  await assert.rejects(f.moves.begin(owner,source+'days/',source+'old-days/',id),/complete import/);
  for(const path of ['profile/','catalog/','connections/'])assert.throws(()=>validateMove(owner,'https://pod.example/alice/'+path,'https://pod.example/alice/renamed/'),/system/);
  assert.throws(()=>validateMove(owner,source,target,'test'),/On Test/);
  assert.doesNotThrow(()=>validateMove(owner,'https://pod.example/alice/connections/test/a/','https://pod.example/alice/connections/test/b/','test'));
 }finally{f.store.close();}
});
test('conflicting import definitions stop commit without losing backup or unlocking',async()=>{
 const f=fixture();try {await f.moves.begin(owner,source,target,id);f.store.db.prepare('UPDATE imports SET definition=?').run(JSON.stringify({...f.definition,enabled:true}));assert.throws(()=>f.moves.commit(owner,id),/changed/);assert.equal(f.moves.blocked(owner),true);assert.equal(f.store.get('climate').targetBase,source);}finally{f.store.close();}
});
test('unflushed stream segments block relocation and release a new gate for upload retries',async()=>{
 const f=fixture();try{f.streams.store.list=()=>[{key:'stream'}];f.streams.store.pending=()=>[{id:'retained'}];await assert.rejects(f.moves.begin(owner,source,target,id),/running/);assert.equal(f.moves.blocked(owner),false);assert.equal(f.store.get('climate').targetBase,source);}finally{f.store.close();}
});
test('scheduler starts no writes while a rename gate is held',async()=>{
 const s=new SyncScheduler({store:{getParticipant:()=>{throw Error('should not read or write');}},authManager:{}});s.resourceMoves={blocked:()=>true};await s.runOne(owner);
});
