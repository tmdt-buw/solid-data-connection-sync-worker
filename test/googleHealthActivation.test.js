import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const cwd = new URL('../', import.meta.url);
const script = `
import { activateGoogleHealthImport } from './src/googleHealthActivation.js';
const owner='https://pod.example/alice/profile/card#me';
const initial={id:'google-health-alice',provider:'personal-google-health',ownerWebId:owner,targetBase:'https://pod.example/alice/health/',operators:[],source:{},schedule:{kind:'interval',seconds:3600},credentials:'encrypted-placeholder',enabled:false,activated:false,leaseUntil:0,state:{nextRunAt:new Date().toISOString()}};
let row=initial, writes=0;
const imports={running:null,googleClientSecret:'server-secret',authorizationStore:{read:(webId)=>webId===owner?{connected:true}:null},store:{get:()=>row,db:{transaction:(callback)=>()=>callback(),prepare:()=>({run:(s)=>{writes++;row={...row,...JSON.parse(s)};}})}}};
const check=(ownerWebId,id)=>{try{return activateGoogleHealthImport({imports,ownerWebId,id})}catch(e){return e.message}};
const foreign=check('https://pod.example/bob/profile/card#me','google-health-alice');
const invalid=check(owner,'../../secret');
const result=check(owner,'google-health-alice');
console.log(JSON.stringify({foreign,invalid,result,writes,enabled:row.enabled,activated:row.activated}));
`;
function run(flag) {
  return JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',script],{cwd,encoding:'utf8',env:{...process.env,GOOGLE_HEALTH_MANAGED_ENABLED:flag}}));
}
test('Google Health activation remains unavailable while feature flag is off',()=>{
  const r=run('false');
  assert.equal(r.writes,0);
  assert.match(r.result,/disabled/);
});
test('activation checks exact owner and leaves scheduled writes disabled',()=>{
  const r=run('true');
  assert.match(r.foreign,/not accessible/);
  assert.match(r.invalid,/Invalid Google Health activation/);
  assert.equal(r.writes,1);
  assert.deepEqual(r.result,{id:'google-health-alice',activated:true,enabled:false});
  assert.equal(r.enabled,false);
});
