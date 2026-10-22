import { createHash } from 'node:crypto';
import { readPublicHistory } from './publicDataHistory.js';
import { discoverPublicData, recordsFromDocument, queryRecords, asCsv, DataQueryError } from './publicDataModel.js';
import { fetchPublicDocument } from './publicCacheFetch.js';
import { isSharedEnvironmentalOriginAllowed } from './environmentalScenarioApi.js';

export const PUBLIC_DATA_PREFIX='/public-data/v1';
const revisionOf=body=>createHash('sha256').update(body).digest('hex');
const normalize=url=>typeof url==='string'?url.replace(/\/+$/,'')+'/':'';

export function publicDataOpenApi(){
  const registry={name:'registry',in:'query',required:true,schema:{type:'string',format:'uri'},description:'Configured registry URL. The service resolves only public distributions from member catalogs.'};
  const queryParameters=[registry,...['from','to','timeField','recordsPath','field','equals','fields','revision'].map(name=>({name,in:'query',schema:{type:'string'},description:({from:'Inclusive ISO timestamp with timezone.',to:'Exclusive ISO timestamp with timezone.',timeField:'Exact key or JSON Pointer identifying the source timestamp.',recordsPath:'JSON Pointer to the record array. Omit for a root array or Solid Sync entries.',field:'Exact key or JSON Pointer for an equality filter.',equals:'Exact scalar value to match.',fields:'Comma-separated keys or JSON Pointers.',revision:'Revision from the first page; required when offset is greater than zero.'})[name]})),{name:'offset',in:'query',schema:{type:'integer',minimum:0,maximum:200000,default:0}},{name:'limit',in:'query',schema:{type:'integer',minimum:1,maximum:1000,default:100}},{name:'format',in:'query',schema:{type:'string',enum:['json','csv','ndjson'],default:'json'}}];
  const response={description:'Source records without invented values or unit conversions. Time windows include from and exclude to.',content:{'application/json':{schema:{$ref:'#/components/schemas/QueryResult'}},'text/csv':{schema:{type:'string'}},'application/x-ndjson':{schema:{type:'string'}}}};
  return {openapi:'3.1.0',info:{title:'Solid Dataspace Public Data API',version:'1.0.0',description:'Read-only access to public catalog-listed Pod data. Original Pod files and permissions are unchanged. JSON Pointer selectors preserve the original data model. CSV protects spreadsheet formulas with a leading apostrophe; JSON/NDJSON preserve exact source values.'},servers:[{url:'./'}],paths:{
    '/datasets':{get:{operationId:'listDatasets',parameters:[registry],responses:{200:{description:'Discoverable distributions. Anonymous data access is checked at query time.'},503:{description:'Registry catalog cache is not ready.'}}}},
    '/services':{get:{operationId:'listServices',parameters:[registry],responses:{200:{description:'Cataloged API services. Endpoints are not invoked.'}}}},
    ...Object.fromEntries(['data','latest'].map(action=>['/datasets/{id}/'+action,{get:{operationId:action==='data'?'queryData':'latestData',parameters:[{name:'id',in:'path',required:true,schema:{type:'string',pattern:'^[a-f0-9]{32}$'}},...queryParameters],responses:{200:response,400:{description:'Invalid or unsupported query.'},403:{description:'Source is not public.'},404:{description:'Distribution is not in this registry or no longer exists.'},409:{description:'Source changed during pagination; restart at offset zero.'},413:{description:'Source or response exceeds bounded query limits.'},422:{description:'Source cannot be interpreted with the requested record or time field.'},429:{description:'Query capacity reached. Retry later.'},503:{description:'Source or catalog is temporarily unavailable.'}}}}]))
  },components:{schemas:{QueryResult:{type:'object',required:['records','count','total','revision','sourceUrl','datasetUrl'],properties:{records:{type:'array',items:{type:'object',additionalProperties:true}},count:{type:'integer'},total:{type:'integer'},revision:{type:'string'},sourceUrl:{type:'string',format:'uri'},datasetUrl:{type:'string',format:'uri'},nextOffset:{type:['integer','null']},timeField:{type:['string','null']}}}}}};
}

export function registerPublicDataRoutes(app,scheduler,{allowedOrigins=[],readDocument=fetchPublicDocument}={}){
  let active=0;const indexes=new Map();
  const route=(path,handler)=>app.get(PUBLIC_DATA_PREFIX+path,(req,res,next)=>{
    res.set({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.vary('Origin');
    const origin=req.get('origin');if(!isSharedEnvironmentalOriginAllowed(origin,allowedOrigins))return res.status(403).json({error:'Origin is not allowed.'});
    if(origin)res.set('Access-Control-Allow-Origin',origin);
    Promise.resolve().then(()=>handler(req,res)).catch(error=>{
      const status=error instanceof DataQueryError?error.status:[401,403].includes(error.status)?403:error.status===404?404:503;
      res.status(status).json({error:error instanceof DataQueryError?error.message:status===403?'Source is not publicly readable.':status===404?'Public source was not found.':'Public source is currently unavailable.'});
    });
  });
  const catalog=req=>{
    const registry=normalize(req.query.registry);
    if(!registry||!scheduler.registries.some(r=>normalize(r.url)===registry))throw new DataQueryError('Registry is not configured.',404);
    const snapshot=scheduler.getCatalog(registry);if(!snapshot)throw new DataQueryError('Registry catalog cache is not ready.',503);
    return {registry,snapshot,...discoverPublicData(snapshot)};
  };
  route('/openapi.json',(_req,res)=>res.json(publicDataOpenApi()));
  route('/datasets',(req,res)=>{const {registry,snapshot,datasets}=catalog(req);res.json({registry,revision:snapshot.revision,updatedAt:snapshot.updatedAt,partial:snapshot.discoveryComplete===false||snapshot.status==='partial',datasets:datasets.map(({podRoot,...d})=>({...d,formats:['json','csv','ndjson']}))});});
  route('/services',(req,res)=>{const {registry,snapshot,services}=catalog(req);res.json({registry,revision:snapshot.revision,services});});
  const query=latest=>async(req,res)=>{
    if(!/^[a-f0-9]{32}$/.test(req.params.id))throw new DataQueryError('Invalid distribution identifier.');
    // Validate the whole query before starting any external request.
    queryRecords([],{...req.query,timeField:req.query.timeField||'timestamp'},{latest:false});
    const {registry,datasets}=catalog(req),source=datasets.find(d=>d.id===req.params.id);
    if(!source)throw new DataQueryError('Distribution is not in this registry.',404);
    if(active>=2){res.set('Retry-After','5');throw new DataQueryError('Query capacity reached. Retry later.',429);}
    active++;
    const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),45000);
    const disconnected=()=>{if(!res.writableEnded)controller.abort();};res.on('close',disconnected);
    try{
      // Recheck metadata and bytes anonymously, even when an index exists.
      // A worker service account must never bypass withdrawn public access.
      await readDocument(source.recordUrl,{signal:controller.signal,accept:'text/turtle',maxBytes:1024*1024});
      let doc;
      const options={signal:controller.signal,maxBytes:32*1024*1024,maxDecodedBytes:64*1024*1024,accept:source.mediaType||'application/json'};
      const environmental=scheduler.getEnvironmentalSources?.(registry)?.sources.find(s=>s.id===source.distributionUrl);
      const url=environmental?.sourceUrl||source.sourceUrl;
      if(environmental&&['ioplant-v1','bicycle-v1'].includes(environmental.adapter)&&url.endsWith('.json')){
        try{doc=await readDocument(url+'.gz',options);}catch(e){if(e.status!==404)throw e;}
      }
      doc ||= await readDocument(url,options);
      const history=await readPublicHistory(doc,req.query,readDocument,options);
      const revision=history?.revision||revisionOf(doc.body);
      if((Number(req.query.offset||0)>0&&!req.query.revision)||(req.query.revision&&req.query.revision!==revision))throw new DataQueryError('Source revision changed or is missing. Restart pagination at offset zero.',409);
      const key=registry+'\n'+source.id+'\n'+revision+'\n'+(req.query.recordsPath||'');
      let records=history?.records||indexes.get(key);
      if(!records){records=recordsFromDocument(doc.body,doc.contentType,{recordsPath:req.query.recordsPath||''});if(Buffer.byteLength(doc.body)<=16*1024*1024){if(indexes.size>=2)indexes.delete(indexes.keys().next().value);indexes.set(key,records);}}
      const result=queryRecords(records,history?{...req.query,timeField:history.timeField}:req.query,{latest});
      const envelope={...result,revision,registry,datasetUrl:source.datasetUrl,distributionUrl:source.distributionUrl,sourceUrl:doc.url,...(history?{sourceUrls:history.sourceUrls}:{}),conformsTo:source.conformsTo};
      const format=req.query.format||'json';const body=format==='csv'?asCsv(result.records):format==='ndjson'?result.records.map(r=>JSON.stringify(r)).join('\n')+'\n':JSON.stringify(envelope);
      if(Buffer.byteLength(body)>4*1024*1024)throw new DataQueryError('Response exceeds 4 MiB. Request fewer records or fields.',413);
      res.set({'X-Data-Revision':revision,'X-Total-Count':String(result.total),'Access-Control-Expose-Headers':'X-Data-Revision, X-Total-Count, X-Next-Offset'});
      if(result.nextOffset!==null)res.set('X-Next-Offset',String(result.nextOffset));
      res.type(format==='csv'?'text/csv; charset=utf-8':format==='ndjson'?'application/x-ndjson':'application/json').send(body);
    }finally{clearTimeout(timer);res.off('close',disconnected);active--;}
  };
  route('/datasets/:id/data',query(false));route('/datasets/:id/latest',query(true));
}
