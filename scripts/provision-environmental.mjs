import fs from 'node:fs/promises';
import { Parser, Store, Writer, DataFactory as F } from 'n3';
import { Session } from '@inrupt/solid-client-authn-node';
import { ImportStore, ManagedImports } from '../src/managedImports.js';
import { openConnectionSecret } from '../src/connectionSecrets.js';
import { ensureImportBase, writeImportResource, hash } from '../src/importStorage.js';
import { config } from '../src/config.js';
import { discoverMemberResources } from '../src/statisticsSources.js';
import { environmentalCatalogSources, ENVIRONMENTAL_PROFILE } from '../src/environmentalCatalog.js';

const action = process.argv[2];
if (!['inventory', 'seed', 'run', 'catalog'].includes(action)) throw Error('Use inventory, seed, run or catalog.');
const store = new ImportStore();
const reference = store.all().find(r => r.provider === 'udsp' && r.ownerWebId.includes('/gesundestal/'));
if (!reference) throw Error('Existing authorized Pod import is missing.');
const credentials = JSON.parse(openConnectionSecret(reference.credentials, reference.ownerWebId, 'import-' + reference.id));
const stations = JSON.parse(await fs.readFile(new URL('../src/importProviders/environmental-stations.json', import.meta.url)));
const pod = reference.ownerWebId.split('/profile/')[0] + '/';
const namespace = config.connectionNamespace;
if (namespace && namespace !== 'test') throw Error('Unsupported deployment namespace.');
const target = pod + (namespace ? 'connections/test/environmental/' : 'public/environmental/');
const backup = '/data/environmental-deployment-20261022' + (namespace ? '-test' : '-prod');
await fs.mkdir(backup, { recursive: true, mode: 0o700 });
const session = new Session();
try {
  await session.login({ oidcIssuer: credentials.issuer, clientId: credentials.clientId, clientSecret: credentials.clientSecret });
  if (session.info.webId !== reference.ownerWebId) throw Error('Owner mismatch.');
  const fetcher = session.fetch.bind(session);
  const { catalogResourceUrl } = await discoverMemberResources(reference.ownerWebId, fetcher);
  const rootUrl = catalogResourceUrl.split('#')[0];
  const response = await fetcher(rootUrl, { headers: { Accept: 'text/turtle' } });
  if (!response.ok) throw Error('Catalog unavailable.');
  const turtle = await response.text();
  const graph = new Store(new Parser({ baseIRI: rootUrl }).parse(turtle));
  const DCAT = 'http://www.w3.org/ns/dcat#', DCT = 'http://purl.org/dc/terms/', TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
  if (action === 'inventory') {
    await fs.writeFile(backup + '/catalog-root.before.ttl', turtle, { flag: 'wx', mode: 0o600 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
    const refs = [...new Set([...graph.getObjects(catalogResourceUrl, DCAT+'dataset', null), ...graph.getObjects(catalogResourceUrl, DCAT+'record', null)].map(r=>r.value.split('#')[0]))];
    const records = [];
    for (const url of refs) {
      const r = await fetcher(url, { headers: { Accept: 'text/turtle' } });
      if (!r.ok) throw Error('Cannot back up catalog record.');
      const body = await r.text();
      await fs.writeFile(backup + '/' + hash(url) + '.ttl', body, { flag: 'wx', mode: 0o600 }).catch(e => { if (e.code !== 'EEXIST') throw e; });
      const g = new Store(new Parser({baseIRI:url}).parse(body));
      records.push({url, titles:g.getObjects(null,DCT+'title',null).map(o=>o.value), downloads:g.getObjects(null,DCAT+'downloadURL',null).map(o=>o.value)});
    }
    await fs.writeFile(backup+'/inventory.json',JSON.stringify(records,null,2));
    console.log(JSON.stringify({catalogResourceUrl,records:records.length,dwd:records.filter(r=>JSON.stringify(r).includes('15200')),backup}));
  }
  if (action === 'seed') {
    await store.db.backup(backup + '/managed-imports.before.sqlite');
    for (const [id, station] of Object.entries(stations)) {
      const name = 'environmental-' + id;
      if (store.get(name)) continue;
      const base = target + id + '/';
      const exists = await fetcher(base, { method: 'HEAD' });
      if (exists.status !== 404) throw Error('New import target already exists.');
      store.seed({id:name,name:station.name,provider:'wuppertal-environmental',ownerWebId:reference.ownerWebId,
        operators:reference.operators,targetBase:base,activated:true,enabled:false,
        schedule:{kind:'interval',seconds:id==='bundesallee'?3600:id.startsWith('dwd-')?7200:600},
        source:{station:id,lookbackDays:14,historyCompression:'gzip'}},
        {issuer:credentials.issuer,clientId:credentials.clientId,clientSecret:credentials.clientSecret});
    }
    console.log(JSON.stringify({seeded:Object.keys(stations).length,namespace:namespace||'prod',enabled:false}));
  }
  if (action === 'run') {
    const managed = new ManagedImports({store});
    for (const id of Object.keys(stations)) {
      const result = await managed.run('environmental-'+id,reference.ownerWebId,{allowPaused:true});
      console.log(JSON.stringify({id,status:result.status,result:result.result,error:result.lastError}));
      if (result.status !== 'success') process.exitCode=1;
    }
  }
  if (action === 'catalog') {
    // Publishing is allowed only after every selected managed import succeeded.
    for (const id of Object.keys(stations)) if (store.get('environmental-'+id)?.state.status !== 'success') throw Error('Verify every import before publishing.');
    const base = namespace ? pod+'connections/test/environmental-catalog/' : pod+'catalog/';
    await ensureImportBase(fetcher, base, reference.ownerWebId);
    await ensureImportBase(fetcher, target, reference.ownerWebId);
    const schema = {
      $schema:'https://json-schema.org/draft/2020-12/schema', $id:ENVIRONMENTAL_PROFILE,
      title:'Environmental station observations, version 1', type:'array', items:{type:'object',required:['station','observedAt','measurements'],
        properties:{station:{type:'object',required:['id','name','latitude','longitude','provider','kind','locationAccuracy'],properties:{
          id:{type:'string',minLength:1},name:{type:'string',minLength:1},latitude:{type:'number',minimum:-90,maximum:90},longitude:{type:'number',minimum:-180,maximum:180},provider:{type:'string'},kind:{enum:['weather','water']},locationAccuracy:{enum:['reported','approximate']}}},
          observedAt:{type:'string',format:'date-time'},measurements:{type:'object',minProperties:1,additionalProperties:{type:'object',required:['value','unit','sourceUrl'],properties:{value:{type:'number'},unit:{enum:['Cel','%','m/s','deg','mm','cm','m3/s']},sourceUrl:{type:'string',format:'uri'},intervalSeconds:{type:'integer',minimum:1}}}}}}
    };
    await writeImportResource(fetcher,target,{op:'write',path:'environmental-observations-v1.schema.json',type:'application/schema+json',data:Buffer.from(JSON.stringify(schema,null,2))},backup+'/writes');
    const documents=[], now=new Date().toISOString(), refs=[];
    for (const [id, station] of Object.entries(stations)) {
      const url=base+'ds/environmental-'+id+'.ttl', topic=url+'#it', dist=url+'#gzip';
      const w=new Writer({prefixes:{dcat:DCAT,dcterms:DCT}});
      const iri=(s,p,o)=>w.addQuad(F.namedNode(s),F.namedNode(p),F.namedNode(o));
      const lit=(s,p,o)=>w.addQuad(F.namedNode(s),F.namedNode(p),F.literal(o));
      iri(url,TYPE,DCAT+'CatalogRecord');iri(url,'http://xmlns.com/foaf/0.1/primaryTopic',topic);
      lit(url,DCT+'modified',now);iri(topic,TYPE,DCAT+'Dataset');lit(topic,DCT+'title',station.name);lit(topic,DCT+'identifier',id);
      lit(topic,DCT+'description',station.kind==='water'
        ? 'Gemessene Wasserstands- und Abflusswerte am Standort '+station.name+'. Wasserstände beziehen sich auf den jeweiligen Pegelnullpunkt. '+(id==='wupper-kluserbruecke'?'Enthält außerdem Wassertemperatur. ':'')+'Fortgeschriebene Gzip-Historie aus Data Connection; keine Prognosewerte.'
        : 'Gemessene Wetterdaten am Standort '+station.name+'. '+(station.note||'')+' Fortgeschriebene Gzip-Historie aus Data Connection. Niederschlag, soweit vorhanden, enthält abgeschlossene Tagesintervalle. Keine Prognosewerte.');
      lit(topic,DCT+'publisher',station.provider);iri(topic,DCT+'creator',reference.ownerWebId);lit(topic,DCT+'accessRights','public');lit(topic,DCT+'issued',now);lit(topic,DCT+'modified',now);
      iri(topic,DCAT+'theme','https://w3id.org/solid-dataspace-manager/theme/wetter-und-klima');
      iri(topic,DCAT+'distribution',dist);iri(dist,TYPE,DCAT+'Distribution');lit(dist,DCAT+'mediaType','application/gzip');
      iri(dist,DCT+'conformsTo',ENVIRONMENTAL_PROFILE);iri(dist,DCAT+'downloadURL',target+id+'/'+id+'.json.gz');
      const env='https://w3id.org/solid-dataspace/environmental#', geo='http://www.w3.org/2003/01/geo/wgs84_pos#', node=url+'#station';
      iri(dist,env+'station',node);iri(node,TYPE,env+'Station');
      lit(node,env+'stationId',id==='dwd-05717-hourly'?'dwd-05717':id);lit(node,DCT+'title',station.name);
      lit(node,env+'kind',station.kind);lit(node,geo+'lat',String(station.latitude));lit(node,geo+'long',String(station.longitude));
      lit(node,DCT+'publisher',station.provider);lit(node,env+'locationAccuracy',station.locationAccuracy);
      lit(node,env+'maxAgeSeconds','86400');

      const body=await new Promise((resolve,reject)=>w.end((e,s)=>e?reject(e):resolve(s)));
      documents.push({url,body,contentType:'text/turtle'});refs.push(topic);
      await writeImportResource(fetcher,base,{op:'write',path:'ds/environmental-'+id+'.ttl',type:'text/turtle',data:Buffer.from(body),mode:'create'},backup+'/writes');
    }
    const stagedRoot=namespace?base+'cat.ttl':rootUrl, stagedTopic=namespace?stagedRoot+'#it':catalogResourceUrl;
    const additions=refs.filter(ref=>!graph.countQuads(catalogResourceUrl,DCAT+'dataset',ref,null)).map(ref=>`<${stagedTopic}> <${DCAT}dataset> <${ref}> .`).join('\n');
    const body=(namespace?`<${stagedTopic}> a <${DCAT}Catalog> .\n`:turtle)+'\n'+additions+'\n';
    const stagedSnapshot={members:[{webId:reference.ownerWebId,catalogUrl:stagedTopic}],documents:[{url:stagedRoot,body,contentType:'text/turtle'},...documents]};
    if(environmentalCatalogSources(stagedSnapshot).length!==Object.keys(stations).length) throw Error('Catalog source discovery verification failed.');
    await writeImportResource(fetcher,base,{op:'write',path:'cat.ttl',type:'text/turtle',data:Buffer.from(body),...(namespace?{}:{expectedHash:hash(Buffer.from(turtle))})},backup+'/writes');
    await fs.writeFile(backup+'/catalog-snapshot.json',JSON.stringify(stagedSnapshot));
    console.log(JSON.stringify({catalog:stagedRoot,sources:refs.length,backup}));
  }
} finally { await session.logout().catch(()=>{}); store.close(); }
