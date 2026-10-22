import test from 'node:test';
import assert from 'node:assert/strict';
import { environmentalCatalogSources, ENVIRONMENTAL_PROFILE } from '../src/environmentalCatalog.js';
const root='https://pod.example/alice/', catalog=root+'catalog/cat.ttl', record=root+'catalog/ds/weather.ttl';
const prefixes='@prefix dcat: <http://www.w3.org/ns/dcat#>. @prefix dct: <http://purl.org/dc/terms/>. @prefix foaf: <http://xmlns.com/foaf/0.1/>. ';
function snapshot(download=root+'public/data.json.gz', profile=ENVIRONMENTAL_PROFILE) {
 return {members:[{webId:root+'profile/card#me',catalogUrl:catalog+'#it'}],documents:[
  {url:catalog,body:prefixes+`<#it> a dcat:Catalog; dcat:dataset <${record}#it>.`},
  {url:record,body:prefixes+`<> a dcat:CatalogRecord; foaf:primaryTopic <#it>. <#it> a dcat:Dataset; dct:title "Station"; dcat:distribution <#d>. <#d> a dcat:Distribution; dct:conformsTo <${profile}>; dcat:downloadURL <${download}>.`}
 ]};
}
test('discovers only profile-conformant distributions referenced by the registry member catalog',()=>{
 assert.equal(environmentalCatalogSources(snapshot()).length,1);
 const hidden=snapshot();hidden.members=[];assert.deepEqual(environmentalCatalogSources(hidden),[]);
 const unlinked=snapshot();unlinked.documents[0].body=prefixes+'<#it> a dcat:Catalog.';assert.deepEqual(environmentalCatalogSources(unlinked),[]);
});
test('does not fetch foreign Pods, internal addresses, credentials or arbitrary schemas',()=>{
 for(const url of ['https://foreign.example/a.json','https://pod.example/bob/a.json','http://127.0.0.1/a.json','https://user:pw@pod.example/alice/a.json','https://pod.example/alice/a.json?secret=1']) assert.deepEqual(environmentalCatalogSources(snapshot(url)),[]);
 assert.deepEqual(environmentalCatalogSources(snapshot(undefined,'https://example.test/unrelated')),[]);
});
