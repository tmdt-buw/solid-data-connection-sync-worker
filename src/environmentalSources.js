import { Parser, Store } from 'n3';
import { ENVIRONMENTAL_PROFILE } from './environmentalCatalog.js';
export const ENV = 'https://w3id.org/solid-dataspace/environmental#';
const DCAT='http://www.w3.org/ns/dcat#',DCT='http://purl.org/dc/terms/',TYPE='http://www.w3.org/1999/02/22-rdf-syntax-ns#type',TOPIC='http://xmlns.com/foaf/0.1/primaryTopic';
export const ADAPTERS = ['environmental-v1','ioplant-v1','bicycle-v1','dwd-daily-v1','community-v1','solid-sync-v1','openmeteo-weather-v1','openmeteo-air-v1'];
export function samePod(url,root){try{const u=new URL(url),r=new URL(root);return u.protocol==='https:'&&u.origin===r.origin&&u.pathname.startsWith(r.pathname)&&!u.username&&!u.password&&!u.search&&!u.hash;}catch{return false;}}
function adapterFor(schemas){
 if(schemas.includes(ENVIRONMENTAL_PROFILE))return 'environmental-v1';
 const suffix={ 'openmeteo-airquality-local-v1.schema.json':'openmeteo-air-v1','ioplant-observations-v1.schema.json':'ioplant-v1','bicycle-counter-events-v1.schema.json':'bicycle-v1','sensor-community-local-v1.schema.json':'community-v1','weatherstation-gzip-v1.ttl':'solid-sync-v1','weatherstation-snapshots-v1.schema.json':'solid-sync-v1'};
 for(const schema of schemas){for(const [name,id]of Object.entries(suffix))if(schema.endsWith('/'+name))return id;
  if(schema.startsWith('https://raw.githubusercontent.com/open-meteo/open-meteo/main/openapi/forecast.yml'))return 'openmeteo-weather-v1';
  if(schema.startsWith('https://raw.githubusercontent.com/open-meteo/open-meteo/main/openapi/air-quality.yml'))return 'openmeteo-air-v1';
 }
 return null;
}
/** Station identity and location are metadata, independent of measurement availability. */
export function catalogStationMetadata(graph, distribution, recordUrl) {
 const geo = 'http://www.w3.org/2003/01/geo/wgs84_pos#';
 const get = (subject, predicate) => graph.getObjects(subject, predicate, null);
 const value = (subject, predicate) => get(subject, predicate)[0]?.value;
 const result = new Map();
 for (const node of get(distribution, ENV+'station').slice(0, 512)) {
  if (!node.value.startsWith(recordUrl+'#') || !graph.countQuads(node,TYPE,ENV+'Station',null)) continue;
  const id=value(node,ENV+'stationId'), name=value(node,DCT+'title'), kind=value(node,ENV+'kind');
  const latitude=get(node,geo+'lat'), longitude=get(node,geo+'long');
  if (!id || id.length>512 || !name || name.length>512 || !['weather','water','soil','bicycle'].includes(kind) || latitude.length!==1 || longitude.length!==1) continue;
  const lat=Number(latitude[0].value), lon=Number(longitude[0].value);
  if (!latitude[0].value.trim() || !longitude[0].value.trim() || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat)>90 || Math.abs(lon)>180) continue;
  const maxAge=Number(value(node,ENV+'maxAgeSeconds'));
  const observed=value(node,ENV+'lastObservedAt');
  const station={id,name,kind,lat,lon,provider:value(node,DCT+'publisher')||'',
   locationAccuracy:value(node,ENV+'locationAccuracy')||'reported',
   locationSource:value(node,ENV+'locationSource')||recordUrl,
   maxAgeSeconds:Number.isFinite(maxAge)&&maxAge>=60&&maxAge<=604800?maxAge:86400,
   lastObservedAt:observed&&Number.isFinite(Date.parse(observed))?observed:null};
  // Conflicting descriptions are not resolved by guessing a location.
  if (result.has(id) && JSON.stringify(result.get(id))!==JSON.stringify(station)) result.set(id,null);
  else if (!result.has(id)) result.set(id,station);
 }
 return [...result.values()].filter(Boolean);
}
/** Discover only distributions reached from this registry's actual member catalogs.
 * Adapter IDs select reviewed bundled code; metadata is never evaluated as code. */
export function discoverEnvironmentalSources(snapshot){
 const docs=new Map(snapshot.documents.map(d=>[d.url,d])),out=new Map();
 for(const member of snapshot.members){
  const index=member.webId.indexOf('/profile/');if(index<0)continue;const root=member.webId.slice(0,index)+'/';
  try{
   const catalog=docs.get(member.catalogUrl.split('#')[0]);if(!catalog||!samePod(catalog.url,root))continue;
   const cg=new Store(new Parser({baseIRI:catalog.url}).parse(catalog.body));
   const refs=[...cg.getObjects(member.catalogUrl,DCAT+'dataset',null),...cg.getObjects(member.catalogUrl,DCAT+'record',null)];
   for(const ref of refs){
    const doc=docs.get(ref.value.split('#')[0]);if(!doc||!samePod(doc.url,root))continue;
    try{
     const g=new Store(new Parser({baseIRI:doc.url}).parse(doc.body));const topics=g.getObjects(doc.url,TOPIC,null);
     if(!g.countQuads(doc.url,TYPE,DCAT+'CatalogRecord',null)||topics.length!==1||!topics[0].value.startsWith(doc.url+'#')||!g.countQuads(topics[0],TYPE,DCAT+'Dataset',null))continue;
     const topic=topics[0],get=(s,p)=>g.getObjects(s,p,null).map(t=>t.value),value=(s,p)=>get(s,p)[0]||'';
     for(const dist of g.getObjects(topic,DCAT+'distribution',null)){
      if(!dist.value.startsWith(doc.url+'#')||!g.countQuads(dist,TYPE,DCAT+'Distribution',null))continue;
      const schemas=get(dist,DCT+'conformsTo');if(!schemas.length)continue;
      const adapter=value(dist,ENV+'adapter')||adapterFor(schemas);if(!ADAPTERS.includes(adapter))continue;
      const urls=get(dist,DCAT+'downloadURL');if(urls.length!==1||!samePod(urls[0],root))continue;
      let parameters={};const text=value(dist,ENV+'parameters');if(text){if(text.length>8192)continue;parameters=JSON.parse(text);if(!parameters||Array.isArray(parameters)||typeof parameters!=='object')continue;}
      const container=get(dist,DCAT+'accessURL').find(url=>url.endsWith('/')&&samePod(url,root))||null;
      const source={id:dist.value,sourceUrl:urls[0],catalogUrl:topic.value,recordUrl:doc.url,registryUrl:snapshot.registryUrl,
       ownerWebId:member.webId,podName:new URL(root).pathname.split('/').filter(Boolean).at(-1),name:value(topic,DCT+'title')||topic.value,
       description:value(topic,DCT+'description'),publisher:value(topic,DCT+'publisher'),creator:value(topic,DCT+'creator'),
       issued:value(topic,DCT+'issued'),modified:value(topic,DCT+'modified'),themes:get(topic,DCAT+'theme'),
       mediaType:value(dist,DCAT+'mediaType'),schemaUrls:schemas,adapter,parameters,containerUrl:container,stations:catalogStationMetadata(g,dist,doc.url)};
      out.set(source.id,source);
     }
    }catch{/* One malformed description must not hide other sources. */}
   }
  }catch{/* No access or invalid catalog: no sources from this member. */}
 }
 return [...out.values()].slice(0,256);
}
export async function resolveEnvironmentalSource(source,readDocument,signal){
 let files=[{url:source.sourceUrl,time:null}],selected=source.sourceUrl;
 if(source.containerUrl&&['community-v1','dwd-daily-v1'].includes(source.adapter)){
  const doc=await readDocument(source.containerUrl,{signal,accept:'text/turtle',maxBytes:8*1024*1024});
  const graph=new Store(new Parser({baseIRI:source.containerUrl}).parse(doc.body));
  const children=graph.getObjects(source.containerUrl,'http://www.w3.org/ns/ldp#contains',null).map(t=>t.value).filter(url=>samePod(url,source.containerUrl)&&!url.slice(source.containerUrl.length).includes('/'));
  if(children.length>10000)throw Error('Archive listing exceeds limit.');
  files=children.flatMap(url=>{const name=decodeURIComponent(url.slice(source.containerUrl.length));
   if(source.adapter==='community-v1'){
    const m=/^[A-Za-z0-9_-]+-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z\.json$/.exec(name);if(!m)return [];
    const iso=`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`,time=Date.parse(iso);
    return Number.isFinite(time)&&new Date(time).toISOString()===iso.replace('Z','.000Z')?[{url,time}]:[];
   }
   const m=/^produkt_klima_tag_(\d{8})_(\d{8})_(\d{5})\.csv$/.exec(name);
   if(!m||m[3]!==String(source.parameters.id))return [];
   const day=m[2],time=Date.parse(`${day.slice(0,4)}-${day.slice(4,6)}-${day.slice(6,8)}T00:00:00Z`);return Number.isFinite(time)?[{url,time}]:[];
  }).sort((a,b)=>a.time-b.time||a.url.localeCompare(b.url));
  if(!files.length)throw Error('No catalog-linked archive files.');if(files.length>4096)throw Error('Archive exceeds limit.');
  selected=files.at(-1).url;
 }
 return {...source,sourceUrl:selected,declaredDownloadUrl:source.sourceUrl,files};
}
export async function readEnvironmentalSource(url,source,readDocument,signal){
 const options={signal,maxBytes:32*1024*1024,maxDecodedBytes:128*1024*1024,accept:source.adapter==='dwd-daily-v1'?'text/csv':'application/json'};
 if(['ioplant-v1','bicycle-v1'].includes(source.adapter)&&url.endsWith('.json')){
  try{return await readDocument(url+'.gz',options);}catch(e){if(e.status!==404)throw e;}
 }
 return readDocument(url,options);
}
