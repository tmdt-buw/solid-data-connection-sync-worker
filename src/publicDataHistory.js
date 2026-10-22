import { createHash } from 'node:crypto';
import { DataQueryError, observationTime, pointer, recordsFromDocument } from './publicDataModel.js';

/** Read the existing Observation history index, never create or rewrite it.
 * Only exact, same-directory daily filenames from that index are followed.
 * Failure of any selected day fails the query instead of silently truncating history. */
export async function readPublicHistory(document, query, readDocument, options) {
  let index;
  try { index=JSON.parse(document.body); } catch { return null; }
  if(index?.profile!=='Observation history')return null;
  if(!Array.isArray(index.days)||index.days.length>10000)throw new DataQueryError('Invalid observation history index.',422);
  const base=new URL('.',document.url),name=new URL(document.url).pathname.split('/').at(-1);
  const from=query.from?observationTime(query.from):-Infinity,to=query.to?observationTime(query.to):Infinity;
  const seen=new Set();
  const days=index.days.filter(day=>{
    const time=observationTime(String(day?.date)+'T00:00:00Z');
    if(!Number.isFinite(time)||seen.has(day.date)||day.file!==`${name}.day-${day.date}.json`||day.compressedFile&&day.compressedFile!==day.file+'.gz')throw new DataQueryError('Invalid observation history index.',422);
    seen.add(day.date);return time<to&&time+86400000>from;
  }).sort((a,b)=>a.date.localeCompare(b.date));
  if(days.length>31)throw new DataQueryError('Select a time window of at most 31 history days.',413);
  const timestampPath=query.timeField||index.timestampPath;
  if(typeof timestampPath!=='string'||!timestampPath)throw new DataQueryError('History index requires a timestamp field.',422);
  pointer({},timestampPath);
  const hash=createHash('sha256').update(document.body),records=[],sourceUrls=[];let bytes=Buffer.byteLength(document.body);
  for(const day of days){
    const url=new URL(day.compressedFile||day.file,base).href;
    const doc=await readDocument(url,options);bytes+=Buffer.byteLength(doc.body);
    if(bytes>64*1024*1024)throw new DataQueryError('History exceeds 64 MiB. Select a smaller time window.',413);
    sourceUrls.push(doc.url);hash.update(url).update(doc.body);
    const rows=recordsFromDocument(doc.body,doc.contentType,{recordsPath:query.recordsPath||''});
    if(records.length+rows.length>200000)throw new DataQueryError('Source exceeds 200000 records.',413);
    for(const row of rows)records.push(row);
  }
  return {records,revision:hash.digest('hex'),sourceUrls,timeField:timestampPath};
}
