// Explicitly approved public access only. Never invoked by worker startup.
import fs from 'node:fs/promises';
import assert from 'node:assert/strict';
import {Session} from '@inrupt/solid-client-authn-node';
import {getSourceUrl,getResourceInfoWithAcl,hasResourceAcl,getResourceAcl,hasFallbackAcl,getFallbackAcl,createAclFromFallbackAcl,setPublicResourceAccess,setPublicDefaultAccess,saveAclFor,getAgentResourceAccess,getAgentDefaultAccess,getSolidDataset,getContainedResourceUrlAll} from '@inrupt/solid-client';
import {ImportStore} from '../src/managedImports.js';
import {openConnectionSecret} from '../src/connectionSecrets.js';
import {config} from '../src/config.js';
import {hash} from '../src/importStorage.js';
assert(process.argv.includes('--approved-public-read'),'Requires explicit approval for public read access.');
assert(!config.connectionNamespace,'Test remains private.');
const store=new ImportStore(),reference=store.all().find(r=>r.provider==='udsp'&&r.ownerWebId.includes('/gesundestal/'));
const credentials=JSON.parse(openConnectionSecret(reference.credentials,reference.ownerWebId,'import-'+reference.id));
const pod=reference.ownerWebId.split('/profile/')[0]+'/',base=pod+'public/environmental/';
const backup='/data/environmental-deployment-20261022-prod/access/'+Date.now();
const stations=JSON.parse(await fs.readFile(new URL('../src/importProviders/environmental-stations.json',import.meta.url)));
const session=new Session();
try{
 await session.login({oidcIssuer:credentials.issuer,clientId:credentials.clientId,clientSecret:credentials.clientSecret});assert.equal(session.info.webId,reference.ownerWebId);
 const fetcher=session.fetch.bind(session);
 const expected=[base+'environmental-observations-v1.schema.json',...Object.keys(stations).map(id=>base+id+'/')];
 const contents=getContainedResourceUrlAll(await getSolidDataset(base,{fetch:fetcher}));assert(contents.length===expected.length&&contents.every(url=>expected.includes(url)),'Unexpected resource in new public collection');
 const resources=[base,...Object.keys(stations).map(id=>pod+'catalog/ds/environmental-'+id+'.ttl')];
 await fs.mkdir(backup,{recursive:true,mode:0o700});
 for(const url of resources){
  const raw=await fetcher(url+'.acl',{headers:{Accept:'text/turtle'}});
  const prior=raw.ok?await raw.text():null;assert(raw.ok||raw.status===404);
  const etag=raw.headers.get('etag');if(prior)assert(etag&&!etag.startsWith('W/'));
  await fs.writeFile(backup+'/'+hash(url)+'.json',JSON.stringify({url,aclUrl:url+'.acl',etag,exists:prior!==null,body:prior}),{flag:'wx',mode:0o600});
  const resource=await getResourceInfoWithAcl(url,{fetch:fetcher});
  assert(hasResourceAcl(resource)||hasFallbackAcl(resource),'Cannot preserve inherited access');
  let acl=hasResourceAcl(resource)?getResourceAcl(resource):createAclFromFallbackAcl(resource);
  const inherited=hasResourceAcl(resource)?getResourceAcl(resource):getFallbackAcl(resource);
  const inheritedResponse=await fetcher(getSourceUrl(inherited),{headers:{Accept:'text/turtle'}});assert(inheritedResponse.ok,'Cannot back up effective ACL');const previous=await inheritedResponse.text();
  await fs.writeFile(backup+'/'+hash(url)+'.effective-before.ttl',previous,{mode:0o600});
  assert(getAgentResourceAccess(acl,reference.ownerWebId)?.control,'Owner control must be retained');
  acl=setPublicResourceAccess(acl,{read:true,append:false,write:false,control:false});
  if(url===base){assert(getAgentDefaultAccess(acl,reference.ownerWebId)?.control);acl=setPublicDefaultAccess(acl,{read:true,append:false,write:false,control:false});}
  const conditional=(target,init={})=>{if(init.method?.toUpperCase()==='PUT'){assert.equal(String(target),url+'.acl');const headers=new Headers(init.headers);headers.set(prior?'If-Match':'If-None-Match',prior?etag:'*');init={...init,headers};}return fetcher(target,init);};
  await saveAclFor(resource,acl,{fetch:conditional});
  const publicResponse=await fetch(url,{method:'HEAD'});assert(publicResponse.ok,'Public read verification failed');
 }
 console.log(JSON.stringify({newPublicCollection:base,newCatalogRecords:Object.keys(stations).length,existingAccessUnchanged:true,backup}));
}finally{await session.logout().catch(()=>{});store.close();}
