import fs from 'node:fs/promises';
import { Parser, Store, Writer, DataFactory as F } from 'n3';
import { Session } from '@inrupt/solid-client-authn-node';
import { getSolidDataset, getContainedResourceUrlAll } from '@inrupt/solid-client';
import { ImportStore } from '../src/managedImports.js';
import { openConnectionSecret } from '../src/connectionSecrets.js';
import { writeImportResource, hash } from '../src/importStorage.js';
import { config } from '../src/config.js';
const apply=process.argv.includes('--apply');
if(apply&&config.connectionNamespace)throw Error('Publish DWD catalog amendments only after Test verification.');
const store=new ImportStore(),row=store.all().find(r=>r.provider==='udsp'&&r.ownerWebId.includes('/gesundestal/'));
const credentials=JSON.parse(openConnectionSecret(row.credentials,row.ownerWebId,'import-'+row.id));
const session=new Session(),pod=row.ownerWebId.split('/profile/')[0]+'/',DCAT='http://www.w3.org/ns/dcat#',DCT='http://purl.org/dc/terms/';
try{
 await session.login({oidcIssuer:credentials.issuer,clientId:credentials.clientId,clientSecret:credentials.clientSecret});
 const fetcher=session.fetch.bind(session), candidates=[];
 for(const [id,record,folder] of [
  ['05717','2ef492fa-5062-4277-b59b-b10196ac6e37','wuppertal-buchenhofen-nordrhein-westfalen-05717'],
  ['15200','e7bea517-1310-4ae7-97ed-138c4170cc4f','wuppertal-nordrhein-westfalen-15200']]){
  const url=pod+'catalog/ds/'+record+'.ttl',response=await fetcher(url,{headers:{Accept:'text/turtle'}});
  if(!response.ok)throw Error('Existing DWD catalog unavailable.');
  const before=await response.text(),graph=new Store(new Parser({baseIRI:url}).parse(before)),container=pod+'public/dwd/daily-climate/'+folder+'/';
  const resources=getContainedResourceUrlAll(await getSolidDataset(container,{fetch:fetcher}));
  const files=resources.filter(u=>new RegExp('produkt_klima_tag_\\d{8}_\\d{8}_'+id+'\\.csv$').test(u)).sort();
  if(!files.length)throw Error('No existing DWD files.');
  const dist=url+'#currentArchive',n=F.namedNode;
  graph.addQuad(n(url+'#it'),n(DCAT+'distribution'),n(dist));
  graph.addQuad(n(dist),n('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'),n(DCAT+'Distribution'));
  graph.addQuad(n(dist),n(DCT+'title'),F.literal('Fortlaufendes DWD-Tagesarchiv'));
  graph.addQuad(n(dist),n(DCAT+'accessURL'),n(container));
  graph.removeMatches(dist,DCAT+'downloadURL',null,null);
  graph.addQuad(n(dist),n(DCAT+'downloadURL'),n(files.at(-1)));
  graph.addQuad(n(dist),n(DCAT+'mediaType'),F.literal('text/csv'));
  graph.addQuad(n(dist),n(DCT+'conformsTo'),n('https://opendata.dwd.de/climate_environment/CDC/observations_germany/climate/daily/kl/DESCRIPTION_obsgermany-climate-daily-kl_en.pdf'));
  const w=new Writer({prefixes:{dcat:DCAT,dcterms:DCT}});w.addQuads(graph.getQuads(null,null,null,null));
  const body=await new Promise((resolve,reject)=>w.end((e,t)=>e?reject(e):resolve(t)));
  candidates.push({url,body,contentType:'text/turtle'});
  if(apply)await writeImportResource(fetcher,pod+'catalog/',{op:'write',path:'ds/'+record+'.ttl',type:'text/turtle',data:Buffer.from(body),expectedHash:hash(Buffer.from(before))},'/data/environmental-deployment-20261022-prod/dwd-writes');
 }
 await fs.writeFile('/tmp/environmental-dwd-candidates.json',JSON.stringify(candidates));
 console.log(JSON.stringify({candidates:candidates.length,applied:apply}));
}finally{await session.logout().catch(()=>{});store.close();}
