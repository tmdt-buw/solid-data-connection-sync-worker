import { createHash } from 'node:crypto';
import { Parser, Store } from 'n3';
import { samePod } from './environmentalSources.js';

const DCAT='http://www.w3.org/ns/dcat#', DCT='http://purl.org/dc/terms/', RDF='http://www.w3.org/1999/02/22-rdf-syntax-ns#type', TOPIC='http://xmlns.com/foaf/0.1/primaryTopic';
export const dataId = value => createHash('sha256').update(value).digest('hex').slice(0,32);
export class DataQueryError extends Error { constructor(message,status=400){super(message);this.status=status;} }
const fail = message => { throw new DataQueryError(message); };

// Only catalog-reachable metadata and same-Pod distributions are eligible.
// The actual bytes are always fetched anonymously before being returned.
export function discoverPublicData(snapshot) {
  const docs=new Map(snapshot.documents.map(d=>[d.url,d]));const datasets=new Map(),services=new Map();
  for(const member of snapshot.members){
    try {
      const cat=docs.get(member.catalogUrl.split('#')[0]);if(!cat)continue;
      const root=member.podRoot || (member.webId.includes('/profile/') ? member.webId.split('/profile/')[0]+'/' : new URL('../',cat.url).href);
      if(!samePod(cat.url,root))continue;
      const cg=new Store(new Parser({baseIRI:cat.url}).parse(cat.body));
      const pending=['dataset','datasetSeries','record','service'].flatMap(p=>cg.getObjects(member.catalogUrl,DCAT+p,null).map(t=>t.value));
      const visited=new Set();
      while(pending.length&&visited.size<2048){
        const ref=pending.shift();if(visited.has(ref))continue;visited.add(ref);
        const doc=docs.get(ref.split('#')[0]);if(!doc||!samePod(doc.url,root))continue;
        const g=new Store(new Parser({baseIRI:doc.url}).parse(doc.body));
        const get=(s,p)=>g.getObjects(s,p,null).map(t=>t.value);const value=(s,p)=>get(s,p)[0]||'';
        if(g.countQuads(ref,RDF,DCAT+'CatalogRecord',null)){pending.push(...get(ref,TOPIC));continue;}
        if(g.countQuads(ref,RDF,DCAT+'DataService',null)){
          services.set(ref,{id:dataId(ref),serviceUrl:ref,title:value(ref,DCT+'title'),description:value(ref,DCT+'description'),endpointURL:value(ref,DCAT+'endpointURL'),endpointDescription:value(ref,DCAT+'endpointDescription'),servesDataset:get(ref,DCAT+'servesDataset'),ownerWebId:member.webId});continue;
        }
        if(!g.countQuads(ref,RDF,DCAT+'Dataset',null)&&!g.countQuads(ref,RDF,DCAT+'DatasetSeries',null))continue;
        pending.push(...get(ref,DCAT+'seriesMember'));
        for(const dist of get(ref,DCAT+'distribution')){
          let dg=g;
          if(!g.countQuads(dist,null,null,null)){
            const dd=docs.get(dist.split('#')[0]);if(!dd||!samePod(dd.url,root))continue;
            dg=new Store(new Parser({baseIRI:dd.url}).parse(dd.body));
          }
          const values=p=>dg.getObjects(dist,p,null).map(t=>t.value);
          const url=values(DCAT+'downloadURL')[0],media=values(DCAT+'mediaType')[0]||'';
          if(!url||!samePod(url,root)||new URL(url).pathname.endsWith('/'))continue;
          const schemas=values(DCT+'conformsTo');
          const queryable=/json|csv|ndjson/i.test(media)||/\.(?:json|csv|ndjson)(?:\.gz)?$/i.test(new URL(url).pathname);
          if(!queryable)continue;
          datasets.set(dist,{id:dataId(dist),datasetUrl:ref,distributionUrl:dist,recordUrl:doc.url,sourceUrl:url,podRoot:root,title:value(ref,DCT+'title')||ref,description:value(ref,DCT+'description'),mediaType:media,conformsTo:schemas,ownerWebId:member.webId,podName:new URL(root).pathname.split('/').filter(Boolean).at(-1)||new URL(root).hostname});
        }
      }
    }catch{/* One invalid member cannot expose another member's files. */}
  }
  return {datasets:[...datasets.values()],services:[...services.values()]};
}

export function pointer(object,path){
  if(!path)return object;
  if(typeof path!=='string'||path.length>512)fail('Invalid field path.');
  const keys=path.startsWith('/')?path.slice(1).split('/').map(k=>k.replace(/~1/g,'/').replace(/~0/g,'~')):[path];
  if(keys.length>16||keys.some(k=>['__proto__','prototype','constructor'].includes(k)))fail('Invalid field path.');
  return keys.reduce((o,k)=>o&&typeof o==='object'&&Object.hasOwn(o,k)?o[k]:undefined,object);
}

export function csvRecords(text){
  const first=text.split(/\r?\n/,1)[0], delimiter=first.split(';').length>first.split(',').length?';':',';
  const rows=[];let row=[],cell='',quoted=false;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(c==='"'){if(quoted&&text[i+1]==='"'){cell+='"';i++;}else if(!quoted&&cell.trim())fail('Invalid CSV quoting.');else quoted=!quoted;}
    else if(c===delimiter&&!quoted){row.push(cell);cell='';}
    else if((c==='\n'||c==='\r')&&!quoted){if(c==='\r'&&text[i+1]==='\n')i++;row.push(cell);if(row.some(v=>v.trim()))rows.push(row);row=[];cell='';}
    else cell+=c;
    if(rows.length>200001||row.length>512||cell.length>1048576)fail('CSV exceeds query limits.');
  }
  if(quoted)fail('Unclosed CSV quote.');
  row.push(cell);if(row.some(v=>v.trim()))rows.push(row);
  const names=(rows.shift()||[]).map(n=>n.trim().replace(/^\uFEFF/,''));
  if(!names.length||names.some(n=>!n)||new Set(names).size!==names.length)fail('CSV requires unique column names.');
  return rows.filter(r=>!(r.length===1&&r[0].trim()==='eor')).map(r=>{
    // DWD includes an eor terminator column; keep it as ordinary source data.
    if(r.length!==names.length)fail('CSV column count differs from the header.');
    return Object.fromEntries(names.map((name,i)=>[name,r[i].trim()]));
  });
}

const TIME_FIELDS=['observedAt','measured_at','timeStamp','captured_at','timestamp','time','dateObserved','MESS_DATUM','MESS_DATUM_BEGINN'];
export function recordsFromDocument(body,contentType,{recordsPath=''}={}){
  let data;
  try {
    if(/csv/i.test(contentType))data=csvRecords(body);
    else if(/ndjson|json-seq/i.test(contentType))data=body.replace(/^\u001e/,'').split(/\n|\u001e/).filter(s=>s.trim()).map(s=>JSON.parse(s));
    else data=JSON.parse(body);
  }catch(error){if(error instanceof DataQueryError)throw error;throw new DataQueryError('Source contains invalid structured data.',422);}
  if(recordsPath)data=pointer(data,recordsPath);
  else if(!Array.isArray(data))data=Array.isArray(data?.entries)?data.entries:Array.isArray(data?.features)?data.features:[data];
  if(!Array.isArray(data)||data.some(r=>!r||typeof r!=='object'||Array.isArray(r)))throw new DataQueryError('Select an array of objects with recordsPath.',422);
  if(data.length>200000)throw new DataQueryError('Source exceeds 200000 records.',413);
  return data;
}

export function observationTime(value){
  if(typeof value!=='string')return NaN;
  const v=value.trim();
  // DWD's documented UTC/date encodings. Other numeric values are not guessed.
  if(/^\d{8}(?:\d{2})?$/.test(v))return observationTime(`${v.slice(0,4)}-${v.slice(4,6)}-${v.slice(6,8)}T${v.slice(8)||'00'}:00:00Z`);
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(v))return NaN;
  const [year,month,day]=v.slice(0,10).split('-').map(Number);
  const calendar=new Date(v.slice(0,10)+'T00:00:00Z');
  if(calendar.getUTCFullYear()!==year||calendar.getUTCMonth()+1!==month||calendar.getUTCDate()!==day||Number(v.slice(11,13))>23||Number(v.slice(14,16))>59||Number(v.slice(17,19)||'0')>59)return NaN;
  return Date.parse(v);
}

export function queryRecords(records,query,{latest=false}={}){
  const allowed=new Set(['registry','from','to','timeField','recordsPath','field','equals','fields','offset','limit','format','revision']);
  for(const [key,value]of Object.entries(query))if(!allowed.has(key)||typeof value!=='string'||value.length>2048)fail('Unknown or repeated query parameter.');
  const integer=(key,fallback,max)=>{const v=query[key];if(v===undefined)return fallback;if(!/^\d{1,9}$/.test(v)||Number(v)>max)fail(`Invalid ${key}.`);return Number(v);};
  const limit=integer('limit',100,1000),offset=integer('offset',0,200000);if(!limit)fail('limit must be between 1 and 1000.');
  if(!['json','csv','ndjson'].includes(query.format||'json'))fail('Supported formats are json, csv and ndjson.');
  for(const key of ['timeField','recordsPath','field'])if(query[key])pointer({},query[key]);
  if(query.fields){const fields=query.fields.split(',').map(s=>s.trim());if(fields.length>64||fields.some(f=>!f))fail('Invalid fields.');fields.forEach(f=>pointer({},f));}
  let selected=records;
  if((query.field===undefined)!==(query.equals===undefined))fail('field and equals must be provided together.');
  if(query.field!==undefined)selected=selected.filter(r=>{const v=pointer(r,query.field);return v!==undefined&&v!==null&&typeof v!=='object'&&String(v)===query.equals;});
  const timeField=query.timeField||TIME_FIELDS.find(f=>selected.length&&selected.every(r=>Number.isFinite(observationTime(pointer(r,f)))))||'';
  const timed=latest||query.from!==undefined||query.to!==undefined;
  if(timed&&selected.length&&!timeField)fail('A valid timeField is required for temporal queries.');
  const bound=key=>{if(query[key]===undefined)return key==='from'?-Infinity:Infinity;const n=observationTime(query[key]);if(!/^\d{4}-\d{2}-\d{2}T/.test(query[key])||!Number.isFinite(n))fail(`${key} requires an ISO timestamp with timezone.`);return n;};
  const from=bound('from'),to=bound('to');if(from>=to)fail('from must precede to.');
  if(timed){
    const rows=selected.map((record,index)=>({record,index,time:observationTime(pointer(record,timeField))}));
    if(rows.some(r=>!Number.isFinite(r.time)))throw new DataQueryError('Some records lack a valid timestamp. Choose the correct timeField.',422);
    let sorted=rows.filter(r=>r.time>=from&&r.time<to).sort((a,b)=>a.time-b.time||a.index-b.index);
    if(latest&&sorted.length){const time=sorted.at(-1).time;sorted=sorted.filter(r=>r.time===time);}
    selected=sorted.map(r=>r.record);
  }
  const total=selected.length;let page=selected.slice(offset,offset+limit);
  if(query.fields){const fields=query.fields.split(',').map(s=>s.trim());if(fields.length>64||fields.some(f=>!f))fail('Invalid fields.');page=page.map(row=>Object.fromEntries(fields.map(f=>[f,pointer(row,f)??null])));}
  return {records:page,total,count:page.length,offset,limit,nextOffset:offset+page.length<total?offset+page.length:null,timeField:timeField||null,timeWindow:timed?{from:query.from||null,to:query.to||null,endExclusive:true}:null};
}

export function asCsv(records){
  const columns=[...new Set(records.flatMap(r=>Object.keys(r)))];if(columns.length>512)throw new DataQueryError('Select fewer fields for CSV export.',413);
  const cell=value=>{let text=value==null?'':typeof value==='object'?JSON.stringify(value):String(value);if(/^[=+@\-\t\r]/.test(text)&&!/^[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?$/.test(text))text="'"+text;return '"'+text.replace(/"/g,'""')+'"';};
  return [columns.map(cell).join(','),...records.map(r=>columns.map(c=>cell(r[c])).join(','))].join('\r\n')+'\r\n';
}
