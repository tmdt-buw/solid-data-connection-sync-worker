import test from "node:test";
import assert from "node:assert/strict";
import {
  addUrl,
  createSolidDataset,
  createThing,
  setDatetime,
  setStringNoLocale,
  setThing,
  setUrl,
} from "@inrupt/solid-client";
import {
  analyzeCatalogDataset,
  discoverMemberResources,
  loadActivity,
  loadCatalogItems,
  loadCatalogEvent,
  loadCatalogSurveyEvent,
} from "../src/statisticsSources.js";

const DCAT = "http://www.w3.org/ns/dcat#";
const DCTERMS = "http://purl.org/dc/terms/";
const RDF_TYPE = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";

test("raw RDF catalog analysis counts real values and distribution metadata", () => {
  const documentUrl = "https://pod.example/catalog/ds/weather.ttl";
  const datasetUrl = `${documentUrl}#it`;
  const distributionUrl = `${documentUrl}#distribution`;
  let dataset = createSolidDataset();
  let item = createThing({ url: datasetUrl });
  item = addUrl(item, RDF_TYPE, `${DCAT}Dataset`);
  item = setStringNoLocale(item, `${DCTERMS}identifier`, "weather");
  item = setStringNoLocale(item, `${DCTERMS}title`, "Weather");
  item = setDatetime(item, `${DCTERMS}issued`, new Date("2026-01-01T00:00:00Z"));
  item = setUrl(item, `${DCTERMS}creator`, "https://pod.example/profile#me");
  item = setUrl(item, `${DCTERMS}conformsTo`, "https://pod.example/model.ttl");
  item = setUrl(item, `${DCAT}distribution`, distributionUrl);
  dataset = setThing(dataset, item);
  let distribution = createThing({ url: distributionUrl });
  distribution = setUrl(
    distribution,
    `${DCAT}downloadURL`,
    "https://pod.example/data/weather.csv"
  );
  distribution = setStringNoLocale(distribution, `${DCAT}mediaType`, "text/csv");
  dataset = setThing(dataset, distribution);

  const analyzed = analyzeCatalogDataset(dataset, datasetUrl);
  assert.equal(analyzed.kind, "dataset");
  assert.equal(analyzed.semanticModel, true);
  assert.equal(analyzed.fields.identifier, true);
  assert.equal(analyzed.fields.title, true);
  assert.equal(analyzed.fields.description, false);
  assert.equal(analyzed.fields.distributionUrl, true);
  assert.equal(analyzed.fields.mediaType, true);
});

test("member discovery applies the configured relative activity path", async () => {
  const webId = "https://pod.example/alice/profile/card#me";
  const profileUrl = webId.split("#")[0];
  const turtle = `
@prefix pim: <http://www.w3.org/ns/pim/space#> .
<${webId}> pim:storage <https://storage.example.net/alice/> .
`;
  const fetch = async (url) => {
    const response = new Response(String(url) === profileUrl ? turtle : "", {
      status: String(url) === profileUrl ? 200 : 404,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(response, "url", { value: String(url) });
    return response;
  };
  const resources = await discoverMemberResources(
    webId,
    fetch,
    "private/custom/activity.ttl"
  );
  assert.equal(
    resources.activityUrl,
    "https://storage.example.net/alice/private/custom/activity.ttl"
  );
});

test("member discovery uses the statistics activity path by default", async () => {
  const webId = "https://pod.example/alice/profile/card#me";
  const profileUrl = webId.split("#")[0];
  const turtle = `
@prefix pim: <http://www.w3.org/ns/pim/space#> .
<${webId}> pim:storage <https://storage.example.net/alice/> .
`;
  const fetch = async (url) => {
    const response = new Response(String(url) === profileUrl ? turtle : "", {
      status: String(url) === profileUrl ? 200 : 404,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(response, "url", { value: String(url) });
    return response;
  };

  const resources = await discoverMemberResources(webId, fetch);

  assert.equal(
    resources.activityUrl,
    "https://storage.example.net/alice/statistics/activity/activity.ttl"
  );
});

test("member discovery rejects unsafe pim:storage before it can be used", async () => {
  const webId = "https://pod.example/alice/profile/card#me";
  const profileUrl = webId.split("#")[0];
  const turtle = `
@prefix pim: <http://www.w3.org/ns/pim/space#> .
<${webId}> pim:storage <https://127.0.0.1/private/> .
`;
  const fetched = [];
  const fetch = async (url) => {
    fetched.push(String(url));
    const response = new Response(turtle, {
      status: 200,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(response, "url", { value: String(url) });
    return response;
  };
  await assert.rejects(() => discoverMemberResources(webId, fetch));
  assert.deepEqual(fetched, [profileUrl]);
});

test("catalog traversal ignores external and out-of-Pod references without fetching them", async () => {
  const podRoot = "https://pod.example/alice/";
  const catalogDoc = `${podRoot}catalog/cat.ttl`;
  const safeDatasetDoc = `${podRoot}catalog/ds/good.ttl`;
  const documents = new Map([
    [
      catalogDoc,
      `@prefix dcat: <http://www.w3.org/ns/dcat#> .
       <#it> a dcat:Catalog ;
         dcat:dataset <${safeDatasetDoc}#it>,
           <https://external.example.org/dataset.ttl#it>,
           <https://127.0.0.1/private.ttl#it>,
           <https://pod.example/bob/catalog/ds/private.ttl#it> .`,
    ],
    [
      `${podRoot}catalog/ds/`,
      `@prefix ldp: <http://www.w3.org/ns/ldp#> .
       <${podRoot}catalog/ds/> a ldp:BasicContainer ;
         ldp:contains <${safeDatasetDoc}>, <https://external.example.org/ssrf.ttl> .`,
    ],
    [
      safeDatasetDoc,
      `@prefix dcat: <http://www.w3.org/ns/dcat#> .
       @prefix dcterms: <http://purl.org/dc/terms/> .
       <#it> a dcat:Dataset ; dcterms:identifier "good" ; dcterms:title "Good" .`,
    ],
  ]);
  const fetched = [];
  const fetch = async (url) => {
    const key = String(url);
    fetched.push(key);
    const body = documents.get(key);
    const response = new Response(body || "", {
      status: body === undefined ? 404 : 200,
      headers: { "Content-Type": "text/turtle" },
    });
    Object.defineProperty(response, "url", { value: key });
    return response;
  };
  const result = await loadCatalogItems(`${catalogDoc}#it`, podRoot, fetch);
  assert.equal(result.items.length, 1);
  assert.ok(result.errors.length >= 4);
  assert.equal(fetched.some((url) => url.includes("external.example.org")), false);
  assert.equal(fetched.some((url) => url.includes("127.0.0.1")), false);
  assert.equal(fetched.some((url) => url.includes("/bob/")), false);

  const before = fetched.length;
  const unsafeCatalog = await loadCatalogItems(
    "https://external.example.org/catalog.ttl#it",
    podRoot,
    fetch
  );
  assert.equal(unsafeCatalog.items.length, 0);
  assert.equal(unsafeCatalog.errors.length, 1);
  assert.equal(fetched.length, before);
});

test("activity parser reads the manager heartbeat contract", async () => {
  const activityUrl =
    "https://pod.example/statistics/activity/activity.ttl";
  const turtle = `
@prefix stats: <https://w3id.org/solid-dataspace-manager/statistics#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
<#it> a stats:UsageActivity ;
  stats:lastActiveAt "2026-07-14T07:00:00.000Z"^^xsd:dateTime ;
  stats:activeMonth "2026-07" .
`;
  const fetch = async () =>
    new Response(turtle, {
      status: 200,
      headers: { "Content-Type": "text/turtle" },
    });
  assert.deepEqual(await loadActivity(activityUrl, fetch), {
    lastSeen: "2026-07-14T07:00:00.000Z",
    activeMonth: "2026-07",
  });
});

test("catalog event parser accepts the shared Turtle event contract", async () => {
  const resourceUrl = "https://pod.example/statistics/events/downloads/event-1.ttl";
  const turtle = `
@prefix stats: <https://w3id.org/solid-dataspace-manager/statistics#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
<#event> a stats:CatalogEvent ;
  stats:eventId "123e4567-e89b-42d3-a456-426614174000" ;
  stats:eventType "dataset_download" ;
  stats:datasetUrl "https://data.example/dataset#it"^^xsd:anyURI ;
  stats:datasetTitle "Weather" ;
  stats:occurredAt "2026-07-14T10:00:00.000Z"^^xsd:dateTime .
`;
  const fetch = async () =>
    new Response(turtle, {
      status: 200,
      headers: { "Content-Type": "text/turtle" },
    });
  const event = await loadCatalogEvent(resourceUrl, fetch);
  assert.deepEqual(event, {
    eventId: "123e4567-e89b-42d3-a456-426614174000",
    eventType: "dataset_download",
    datasetUrl: "https://data.example/dataset#it",
    datasetTitle: "Weather",
    registryContext: "",
    occurredAt: "2026-07-14T10:00:00.000Z",
    resourceDocumentUrl: resourceUrl,
  });
});

test("legacy catalog events may contain resourceUrl but it is discarded", async () => {
  const resourceUrl = "https://pod.example/statistics/events/downloads/legacy.ttl";
  const turtle = `
@prefix stats: <https://w3id.org/solid-dataspace-manager/statistics#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
<#event> a stats:CatalogEvent ;
  stats:eventId "223e4567-e89b-42d3-a456-426614174000" ;
  stats:eventType "dataset_download" ;
  stats:datasetUrl "https://data.example/dataset#it"^^xsd:anyURI ;
  stats:datasetTitle "Weather" ;
  stats:resourceUrl "https://data.example/private.csv?token=secret"^^xsd:anyURI ;
  stats:occurredAt "2026-07-14T10:00:00.000Z"^^xsd:dateTime .
`;
  const fetch = async () =>
    new Response(turtle, {
      status: 200,
      headers: { "Content-Type": "text/turtle" },
    });
  const event = await loadCatalogEvent(resourceUrl, fetch);
  assert.equal("resourceUrl" in event, false);
  assert.equal(JSON.stringify(event).includes("token=secret"), false);
});

test("catalog events reject dataset URLs with credentials or query data", async () => {
  const resourceUrl = "https://pod.example/statistics/events/downloads/unsafe.ttl";
  const eventTurtle = (datasetUrl) => `
@prefix stats: <https://w3id.org/solid-dataspace-manager/statistics#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
<#event> a stats:CatalogEvent ;
  stats:eventId "323e4567-e89b-42d3-a456-426614174000" ;
  stats:eventType "dataset_download" ;
  stats:datasetUrl "${datasetUrl}"^^xsd:anyURI ;
  stats:occurredAt "2026-07-14T10:00:00.000Z"^^xsd:dateTime .
`;
  for (const datasetUrl of [
    "https://user:secret@data.example/dataset#it",
    "https://data.example/dataset?token=secret#it",
  ]) {
    const fetch = async () =>
      new Response(eventTurtle(datasetUrl), {
        status: 200,
        headers: { "Content-Type": "text/turtle" },
      });
    await assert.rejects(() => loadCatalogEvent(resourceUrl, fetch));
  }
});

test("catalog survey parser accepts the anonymous per-question Turtle contract", async () => {
  const resourceUrl =
    "https://pod.example/statistics/events/catalog-instances/test/survey-responses/event-1.ttl";
  const turtle = `
@prefix stats: <https://w3id.org/solid-dataspace-manager/statistics#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
<#event> a stats:CatalogSurveyResponse ;
  stats:eventId "123e4567-e89b-42d3-a456-426614174020" ;
  stats:surveyVersion "catalog-usability-v1" ;
  stats:questionId "system_comprehensibility" ;
  stats:rating "4"^^xsd:integer ;
  stats:catalogSurface "embedded" ;
  stats:occurredAt "2026-07-14T10:00:00.000Z"^^xsd:dateTime .
`;
  const fetch = async () =>
    new Response(turtle, {
      status: 200,
      headers: { "Content-Type": "text/turtle" },
    });
  assert.deepEqual(await loadCatalogSurveyEvent(resourceUrl, fetch), {
    eventId: "123e4567-e89b-42d3-a456-426614174020",
    surveyVersion: "catalog-usability-v1",
    question: "system_comprehensibility",
    rating: 4,
    catalogSurface: "embedded",
    occurredAt: "2026-07-14T10:00:00.000Z",
    resourceDocumentUrl: resourceUrl,
  });
});

test("catalog survey parser rejects unsupported versions, questions, ratings, and surfaces", async () => {
  const resourceUrl =
    "https://pod.example/statistics/events/catalog-instances/test/survey-responses/invalid.ttl";
  const turtle = ({
    surveyVersion = "catalog-usability-v1",
    questionId = "dataset_findability",
    rating = "5",
    catalogSurface = "standalone",
  } = {}) => `
@prefix stats: <https://w3id.org/solid-dataspace-manager/statistics#> .
@prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
<#event> a stats:CatalogSurveyResponse ;
  stats:eventId "123e4567-e89b-42d3-a456-426614174021" ;
  stats:surveyVersion "${surveyVersion}" ;
  stats:questionId "${questionId}" ;
  stats:rating "${rating}"^^xsd:integer ;
  stats:catalogSurface "${catalogSurface}" ;
  stats:occurredAt "2026-07-14T10:00:00.000Z"^^xsd:dateTime .
`;
  for (const values of [
    { surveyVersion: "catalog-usability-v2" },
    { questionId: "unknown" },
    { rating: "0" },
    { rating: "4.5" },
    { catalogSurface: "unknown" },
  ]) {
    const fetch = async () =>
      new Response(turtle(values), {
        status: 200,
        headers: { "Content-Type": "text/turtle" },
      });
    await assert.rejects(() => loadCatalogSurveyEvent(resourceUrl, fetch));
  }
});


test("catalog statistics follow canonical records and count distribution-level schemas", async () => {
  const pod = "https://pod.example/alice/";
  const root = pod + "catalog/cat.ttl";
  const record = pod + "custom/record.ttl";
  const docs = {
    [root]: `<#it> a <${DCAT}Catalog>; <${DCAT}record> <${record}>.`,
    [record]: `<> a <${DCAT}CatalogRecord>; <http://xmlns.com/foaf/0.1/primaryTopic> <#dataset>. <#dataset> a <${DCAT}Dataset>; <${DCAT}distribution> <#dist>. <#dist> <${DCAT}downloadURL> <${pod}data.csv>; <${DCTERMS}conformsTo> <${pod}schema.ttl>.`,
  };
  const fetch = async url => {
    const response = new Response(docs[url] || "", { status: docs[url] ? 200 : 404, headers: { "Content-Type": "text/turtle" } });
    Object.defineProperty(response, "url", { value: String(url) });
    return response;
  };
  const { items } = await loadCatalogItems(root + "#it", pod, fetch);
  assert.equal(items.length, 1);
  assert.equal(items[0].semanticModel, true);
});
