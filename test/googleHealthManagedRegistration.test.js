import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const repo = new URL('../', import.meta.url);
const check = (flag) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
import { PROVIDERS, runImport } from './src/importRunner.js';
import { validateImport } from './src/managedImports.js';
import { importTemplates } from './src/importTemplates.js';
const row={id:'health-test',provider:'personal-google-health',ownerWebId:'https://pod.example/alice/profile/card#me',targetBase:'https://pod.example/alice/connections/test/health/',operators:[],schedule:{kind:'interval',seconds:3600},source:{}};
const attempt = (x) => {try{validateImport(x,'test');return 'ok'}catch(e){return e.message}};
const ran = await (async()=>{try {return await runImport(row,{podFetch: async()=>{},backupDir:'/tmp/test',authorizationStore:{},googleClientSecret:'secret',googleHealthRunner:async (_row, opts)=>({safe:opts.clientSecret==='secret'})})}catch(e){return e.message}})();
console.log(JSON.stringify({registered:Object.hasOwn(PROVIDERS,row.provider),templates:importTemplates().some(t=>t.id===row.provider),own:attempt(row),other:attempt({...row,targetBase:'https://pod.example/bob/health/'}),external:attempt({...row,operators:['https://pod.example/bob/profile/card#me']}),existing:attempt({...row,provider:'udsp',targetBase:'https://pod.example/alice/connections/test/imports/'}),ran}));
`],{cwd: new URL('.',repo), env:{...process.env,GOOGLE_HEALTH_MANAGED_ENABLED:flag},encoding:'utf8'}));

test('Google Health registry disabled by default; existing imports stay valid',()=>{
 const result=check('false');
 assert.equal(result.registered,false);
 assert.equal(result.templates,false);
 assert.match(result.own,/Invalid import definition/);
 assert.equal(result.existing,'ok');
 assert.match(result.ran,/disabled/);
});
test('opt-in registry enforces owner-only health paths and routes to adapter',()=>{
 const result=check('true');
 assert.equal(result.registered,true);
 assert.equal(result.templates,false);
 assert.equal(result.own,'ok');
 assert.match(result.other,/Google Health target/);
 assert.match(result.external,/Invalid Google Health import authorization/);
 assert.equal(result.existing,'ok');
 assert.deepEqual(result.ran,{safe:true});
});
