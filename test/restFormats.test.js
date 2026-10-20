import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchCustomApi, nextLink, validateRestOptions } from '../src/restApi.js';
import { saveOriginalPayloads } from '../src/connectionPayloads.js';

const base={endpoint:'https://api.example/data',authType:'none',options:{storageMode:'original'}};
const formats=[
 ['text/csv; charset=windows-1252',Buffer.from([110,97,109,101,10,77,252,108,108,101,114]),'text'],
 ['application/xml',Buffer.from('<data><value>42</value></data>'),'text'],
 ['text/turtle',Buffer.from('@prefix ex:<https://example.org/>. ex:a ex:b "x".'),'text'],
 ['application/n-triples',Buffer.from('<https://e/a> <https://e/b> "x" .'),'text'],
 ['application/ld+json',Buffer.from('{"@id":"https://example.org/x"}'),'json'],
 ['application/pdf',Buffer.from([37,80,68,70,45,49,0,255,128]),'binary'],
 ['application/zip',Buffer.from([80,75,3,4,0,255,128]),'binary'],
 ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',Buffer.from([80,75,3,4,0,255,128]),'binary'],
 ['image/png',Buffer.from([137,80,78,71,13,10,26,10]),'binary'],
 ['application/x-custom-binary',Buffer.from([0,1,128,255]),'binary'],
 ['application/x-ndjson',Buffer.from('{"a":1}\n{"a":2}\n'),'text'],
];
for(const [type,bytes,bodyType] of formats) test(`original ${type} responses retain all bytes`,async()=>{
 const result=await fetchCustomApi(base,{fetcher:async()=>new Response(bytes,{headers:{'content-type':type}})});
 assert.equal(result.bodyType,bodyType);assert.deepEqual(result.rawPages[0].bytes,bytes);assert.equal(result.bytes,bytes.length);
 const puts=[];const resources=await saveOriginalPayloads(async(url,options)=>{puts.push({url,...options});return new Response(null,{status:201});},'https://pod.example/connections/index.json',result.rawPages);
 assert.deepEqual(puts[0].body,bytes);assert.equal(puts[0].headers['Content-Type'],'application/octet-stream');assert.equal(resources[0].content_type,type);assert.equal(resources[0].bytes,bytes.length);
 if(type.includes('windows-1252'))assert.match(result.body,/Müller/);
});
test('XML, form, plain-text and binary POST bodies use the configured media type',async()=>{
 for(const [type,body,encoding] of [['application/xml','<query>test</query>','text'],['application/x-www-form-urlencoded','q=hello%20world&limit=10','text'],['text/plain','a non-JSON query','text'],['application/octet-stream','AP+A','base64']]){
  let call;await fetchCustomApi({...base,method:'POST',options:{...base.options,readOnlyPost:true,requestContentType:type,requestBody:body,requestEncoding:encoding}},{fetcher:async(u,o)=>{call=o;return new Response('ok',{headers:{'content-type':'text/plain'}});}});
  assert.equal(call.headers['content-type'],type);assert.deepEqual(call.body,Buffer.from(body,encoding==='base64'?'base64':'utf8'));
 }
});
test('Link-header pagination handles CSV and relative page URLs without merging files',async()=>{
 const calls=[];const result=await fetchCustomApi({...base,endpoint:'https://api.example/path/start',options:{...base.options,pagination:'link',maxPages:3}},{fetcher:async(url)=>{calls.push(url);return new Response('id,value\n'+calls.length+',x',{headers:{'content-type':'text/csv',...(calls.length===1?{link:'<pages/2>; rel="next"'}:calls.length===2?{link:'<3>; rel="next"'}:{})}});}});
 assert.deepEqual(calls,['https://api.example/path/start','https://api.example/path/pages/2','https://api.example/path/pages/3']);assert.equal(result.rawPages.length,3);
 assert.equal(nextLink('<https://api.example/data?x=a,b>; title="a,b"; rel="next", </prev>; rel="prev"'),'https://api.example/data?x=a,b');
 await assert.rejects(fetchCustomApi({...base,options:{...base.options,pagination:'link',maxPages:1}},{fetcher:async()=>new Response('x',{headers:{link:'</next>; rel="next"'}})}),/More pages/);
});
test('redirects strip credentials and all custom headers at another origin',async()=>{
 const calls=[];await fetchCustomApi({...base,authType:'bearer',authSecret:'test-only-secret',headers:{'x-private':'confidential'},options:{...base.options,followRedirects:true}},{fetcher:async(url,opts)=>{calls.push({url,opts});return calls.length===1?new Response(null,{status:302,headers:{location:'https://files.example/export.zip'}}):new Response(new Uint8Array([0,255]),{headers:{'content-type':'application/zip'}});}});
 assert.equal(calls[0].opts.headers.authorization,'Bearer test-only-secret');assert.deepEqual(Object.keys(calls[1].opts.headers),['Accept']);
});
test('redirects reject private targets, HTTPS downgrades, credential URLs, loops and cross-host POST replay',async()=>{
 for(const location of ['http://api.example/x','https://127.0.0.1/x','https://name:secret@files.example/x','https://api.example/data']){
  let calls=0;await assert.rejects(fetchCustomApi({...base,options:{...base.options,followRedirects:true}},{fetcher:async()=>{calls++;return new Response(null,{status:302,headers:{location}});}}));assert.equal(calls,1);
 }
 await assert.rejects(fetchCustomApi({...base,method:'POST',options:{...base.options,followRedirects:true,readOnlyPost:true}},{fetcher:async()=>new Response(null,{status:307,headers:{location:'https://other.example/'}})}),/POST body/);
});
test('invalid parsing choices, binary-in-JSON history and limits fail without partial results',async()=>{
 assert.throws(()=>validateRestOptions({...base,options:{...base.options,responsePath:'/x'}}),/Field selection/);
 assert.throws(()=>validateRestOptions({...base,options:{...base.options,maxResponseMiB:33}}),/Response limit/);
 assert.throws(()=>validateRestOptions({...base,method:'POST',options:{readOnlyPost:true,requestEncoding:'base64',requestContentType:'text/plain',requestBody:'!bad!'}}),/Base64/);
 assert.throws(()=>validateRestOptions({...base,method:'POST',options:{readOnlyPost:true,requestContentType:'text/plain',requestBody:'x'.repeat(65537)}}),/64 KiB/);
 await assert.rejects(fetchCustomApi({...base,options:{storageMode:'history'}},{fetcher:async()=>new Response(Buffer.from([0,255]),{headers:{'content-type':'application/zip'}})}),/original-file/);
 await assert.rejects(fetchCustomApi({...base,options:{...base.options,maxResponseMiB:1}},{fetcher:async()=>new Response(Buffer.alloc(1024*1024+1))}),/size limit/);
 const bytes=Buffer.from([255,0]);const raw=await fetchCustomApi({...base,options:{...base.options,responseMode:'binary'}},{fetcher:async()=>new Response(bytes,{headers:{'content-type':'application/json'}})});assert.deepEqual(raw.rawPages[0].bytes,bytes);
});
test('original payloads are immutable, reused on repeats and never overwrite collisions',async()=>{
 const files=new Map();const fetch=async(url,opts={})=>{
  if(opts.method==='PUT'){assert.equal(opts.headers['If-None-Match'],'*');if(files.has(url))return new Response(null,{status:412});files.set(url,opts.body);return new Response(null,{status:201});}
  return new Response(files.get(url));
 };
 const pages=[{bytes:Buffer.from([0,255,128]),contentType:'application/zip'}];
 const first=await saveOriginalPayloads(fetch,'https://pod.example/data.json',pages);
 assert.deepEqual(await saveOriginalPayloads(fetch,'https://pod.example/data.json',pages),first);assert.equal(files.size,1);
 files.set(first[0].url,Buffer.from('different'));
 await assert.rejects(saveOriginalPayloads(fetch,'https://pod.example/data.json',pages),/collision/);
 assert.equal(files.get(first[0].url).toString(),'different');
});
