# Solid Data Connection Sync Worker

Central background worker for Solid Dataspace data connections.

The worker runs independently from the browser. It reads Home Assistant and
Custom API connection settings from each participant's Solid Pod and writes
selected data snapshots back to the configured Pod document every ten minutes.

## Runtime

Required service credentials:

- `WORKER_WEBID`
- `WORKER_OIDC_ISSUER`
- `WORKER_CLIENT_ID`
- `WORKER_CLIENT_SECRET`

The Solid Dataspace Manager grants this service WebID access to each
participant's `connections/` container during onboarding or when a Home
Assistant connection is saved.

## Local Run

```bash
npm install
npm start
```

## Docker Compose

```bash
docker compose up -d --build
```

Expose the worker API to the Solid Dataspace Manager with:

```bash
SOLID_SYNC_WORKER_API_URL=http://localhost:8080
SOLID_SYNC_WORKER_WEBID=https://example.org/worker/profile/card#me
```

Health endpoint:

```bash
GET /health
```

Statistics health endpoint (contains no credentials, WebIDs, or Pod paths):

```bash
GET /statistics/health
```

Participant registration:

```bash
POST /participants
```

## Environmental Monitoring scenario

The optional Environmental Monitoring scheduler reuses the worker service WebID
and OIDC client. Every 30 seconds it discovers City Tours donors through one or
more Dataspace registries. For each donor and new `scenarioRunId` it makes at
most one custom `sdm:AccessRequest` for read-only access to the corresponding
restricted activity snapshot. A donor who is a member of multiple registries
still receives only one request; the contribution is associated with every
matching Dataspace partition. A successful authenticated GET, rather than an
inbox decision, is the proof that access was granted.

Enable it with:

```bash
ENVIRONMENTAL_SCENARIO_ENABLED=true
ENVIRONMENTAL_SCENARIO_REGISTRIES_JSON=[{"id":"test","label":"Test","url":"https://pod.example/registries/test/"}]
ENVIRONMENTAL_SCENARIO_MIN_DONORS_PER_ROUTE=1
ENVIRONMENTAL_SCENARIO_POLL_SECONDS=30
ENVIRONMENTAL_SCENARIO_MAX_BYTES=2097152
ENVIRONMENTAL_SCENARIO_REQUEST_TIMEOUT_MS=20000
ENVIRONMENTAL_SCENARIO_MAX_REGISTRIES_PER_POLL=8
ENVIRONMENTAL_SCENARIO_MAX_REGISTRY_ENTRIES_PER_POLL=64
ENVIRONMENTAL_SCENARIO_MAX_REGISTRY_MEMBERS_PER_POLL=32
ENVIRONMENTAL_SCENARIO_DISCOVERY_TIMEOUT_MS=25000
```

When `ENVIRONMENTAL_SCENARIO_REGISTRIES_JSON` is empty, the scheduler reuses
`STATISTICS_REGISTRIES_JSON`. If neither contains registries, the previous
single-source `ENVIRONMENTAL_SCENARIO_OWNER_WEBID`,
`ENVIRONMENTAL_SCENARIO_MARKER_URL`, and
`ENVIRONMENTAL_SCENARIO_DATA_URL_PREFIX` settings remain a deployment-compatible
legacy fallback.

Environmental registry discovery is deliberately bounded per poll by registry,
entry, member, and time limits. Reaching a limit makes that discovery result
partial: previously known sources are retained rather than mistakenly removed.
Only routes meeting the configured contributor minimum enter the public
scenario response. The default minimum is one, so route geometry and derived
activity statistics can represent a single person's contribution. Registry
URLs, member WebIDs, and other direct identifiers are never included, but this
does not make route geometry anonymous or non-identifying. Each route is exposed
in the Dataspace partitions recorded when access was requested. New shared
public-display requests additionally qualify for the shared feed after approval. The
discovery limits apply only to the Environmental Monitoring path and do not
change statistics registry processing.

The marker is a small public JSON document:

```json
{
  "schemaVersion": 1,
  "source": "solid-tours",
  "status": "published",
  "scenarioRunId": "00000000-0000-4000-8000-000000000000",
  "datasetIdentifier": "solid-tours-activity-00000000-0000-4000-8000-000000000000",
  "catalogDatasetUrl": "https://pod.example/catalog/activity#it",
  "distributionUrl": "https://pod.example/hannah/solid-tours/runs/00000000-0000-4000-8000-000000000000/activity.geojson",
  "publishedAt": "2026-08-20T12:00:00.000Z"
}
```

`status: "reset"`, a new run ID, or a missing marker archives the previous
local state and immediately removes its public in-memory result. Reusing an
archived run ID is rejected. The activity resource must not be publicly readable
without authentication; the worker rejects it when an unauthenticated GET
succeeds. It normally contains a schema-3.0 GeoJSON `FeatureCollection`. Its
top-level `properties` are `source: "solid-tours"`, the matching `scenarioRunId`,
`donationScope: "all-completed-activities"`, and an `activityCount` matching
the feature count. Each of its 1 to 100 features has `MultiLineString` geometry
and the City Tours activity summary contract. The total collection is limited
to 20,000 coordinate points and the configured byte limit. Schema-2.0 single
`Feature` snapshots remain readable during migration.

Each feature's properties use `activityType` (`walking` or `cycling`),
`completedDate`, and:

```json
{
  "activitySummary": {
    "distanceMeters": 2250,
    "activeMinutes": 30,
    "durationSource": "default-speed",
    "derivationModel": "solid-tours-demo-v1",
    "averagePaceMinutesPerKm": 13.3,
    "estimatedSteps": 3000
  }
}
```

`durationSource` is `osrm`, `gpx`, or `default-speed`. Walking summaries use
pace plus steps; cycling summaries use `averageSpeedKmh`. Active minutes are
rounded to five minutes and estimated walking steps to 100.

The dashboard uses a shared endpoint without a Dataspace filter:

```text
GET /environmental/scenario/shared
```

It returns the same schema-v2 aggregate to every connected Monitoring view.
Only donations covered by a new `publicationScope: "shared"` request and a
successful authenticated read are included. The existing request/approval flow
is retained; its copy explains reading and public display without deployment
details. The request uses `sdm:purpose "completed-route-shared-public-display"`
and `sdm:publicationScope "shared"`. Older Manager builds reject that purpose;
deploy the updated Manager before users approve new requests.

The scope is frozen atomically with the first request in SQLite. Existing
requests migrate to `dataspace`, including pending and already granted requests;
restarts and registry membership changes cannot expand them. To share an old
donation, reset the health data donation in City Tours, share it again, and
approve its new Environmental Monitoring request. No existing Pod data or ACL
is changed by the worker upgrade.

The shared feed reads the donor-keyed contributions, not a concatenation of
per-Dataspace results: a donation found in five registries still counts once.
Different genuine activities on the same canonical geometry remain separate
activities, displayed together as one route. Revocation/reset removes results
at the next successful worker poll; an already open dashboard observes that
change on its next hourly refresh or when the page is reloaded.

Browser reads allow the configured `WORKER_ALLOWED_ORIGINS` and exact loopback
hosts (`localhost`, `127.0.0.1`, `[::1]`, with any port). CORS reflects only these
origins and does not enable credentials. Other endpoints retain their existing
origin checks. Like the existing route display, these are public derived data,
not private data protected by CORS; CORS is not authentication. The internal
combined state containing old scoped donations is never exposed by this route.

The legacy endpoint remains compatible and requires an explicit partition:

```bash
GET /environmental/scenario?dataspaceId=test
```

A missing or invalid `dataspaceId` returns `400`; an unknown configured
partition returns `404`. Neither case returns the combined cross-registry state.
For a valid partition, the schema-v2 response exposes `routes: null` unless its
status is `ready`. The default and minimum configuration publishes a route from
one distinct WebID and applies that same minimum independently to walking and
cycling details. Route-level contributor, activity, and distance aggregates
include every contribution once the route minimum is met; a walking or cycling
detail remains `null` until that activity type independently meets the configured
minimum. Matching routes are grouped by a SHA-256 key over coordinates rounded
to five decimals, with adjacent duplicates removed and direction plus segment
order canonicalised. Walking pace and cycling speed are aggregated separately.
Completion dates, Pod URLs, WebIDs, run IDs, request IDs, raw properties, and
internal errors are never returned. With one contributor, the published geometry
and statistics can nevertheless be linked to that person through outside
knowledge; the response is de-identified, not anonymous. Responses use
`Cache-Control: no-store`. Raw activity data and sanitized output are not stored
in SQLite; only request and access status are durable.

## Anonymous usage statistics

The optional statistics scheduler reuses the worker's existing service identity.
It never writes statistics into the participant SQLite database. Registry,
activity, catalog-quality, and catalog-event aggregates are stored as JSON
resources in a protected Solid Pod subtree.

Enable it with:

```bash
STATISTICS_ENABLED=true
STATISTICS_POD_BASE_URL=https://pod.example/statistics/
STATISTICS_ADMIN_WEBIDS_JSON=["https://pod.example/profile/card#me"]
STATISTICS_HMAC_SECRET=<at-least-32-random-bytes>
STATISTICS_REGISTRIES_JSON=[{"id":"project","label":"Project","url":"https://pod.example/public/registry/"}]
STATISTICS_EVENT_SOURCES_JSON=[{"id":"test","label":"Test","url":"https://pod.example/statistics/events/catalog-instances/test/downloads/"},{"id":"dace","label":"DACE","url":"https://pod.example/statistics/events/catalog-instances/dace/downloads/"}]
STATISTICS_INCLUDE_LEGACY_EVENT_SOURCE=true
STATISTICS_REFRESH_INTERVAL_MINUTES=15
STATISTICS_TIMEZONE=Europe/Berlin
STATISTICS_RETENTION_MONTHS=24
STATISTICS_RAW_EVENT_RETENTION_DAYS=90
STATISTICS_ACTIVITY_RESOURCE_PATH=statistics/activity/activity.ttl
```

`STATISTICS_REGISTRIES_JSON` also accepts URL strings. The scheduler fails
closed when enabled without a Pod URL, registry, admin, complete service
credentials, or a 32-byte HMAC secret.

Activity reads use exactly `STATISTICS_ACTIVITY_RESOURCE_PATH`. The former
`private/solid-dataspace/statistics/activity.ttl` resource is neither imported
nor read automatically.

`STATISTICS_EVENT_SOURCES_JSON` is an optional JSON array of catalog-instance
event leaf containers. Every item requires a unique slug `id` (1-64 letters,
digits, `.`, `_`, or `-`), a display `label`, and an HTTPS `url`. URLs must use
the exact central-Pod layout
`<STATISTICS_POD_BASE_URL>/events/catalog-instances/<id>/downloads/`; other
origins, Pod subtrees, and ID/path mismatches are rejected. The worker creates
all missing parent containers, creates the configured leaf, and reconciles its ACL:
the worker WebID receives Read, Append, Write, and Control (including defaults),
while `acl:AuthenticatedAgent` receives Append on the leaf only.

For every configured non-Legacy download source, the worker also derives the
canonical sibling
`<STATISTICS_POD_BASE_URL>/events/catalog-instances/<id>/survey-responses/`.
It creates the missing containers and applies the same worker-full-access plus
authenticated-append-only leaf ACL. The Legacy download drain never produces a
survey container, and no additional worker environment variable is required.
Non-canonical source paths fail closed during configuration validation.

The survey contract stores one anonymous Turtle event per answered question.
Supported `questionId` values are `system_comprehensibility` and
`dataset_findability`; `surveyVersion` is `catalog-usability-v1`, `rating` is an
integer from 1 through 5, and `catalogSurface` is `embedded` or `standalone`.
Each event also has a UUID `eventId` and an `occurredAt` timestamp. Ratings 4
and 5 count as positive. The two questions have independent response counts
and therefore independent denominators. WebIDs, dataset URLs, user agents, and
free text are not part of this event contract. These counters measure answers,
not reliably unique people across browsers or devices. The RDF payload is
identity-free, but the authenticated write can still be represented in the
Solid server's operational access logs.

For backwards compatibility, an absent source list reads
`events/downloads/`. With an explicit list, that legacy source is included by
default as well, so old catalog clients keep working during migration. Set
`STATISTICS_INCLUDE_LEGACY_EVENT_SOURCE=false` only after all writers use their
instance-specific container. The worker then removes authenticated append from
an existing legacy leaf without recreating a missing one. An existing legacy
leaf remains a read-only drain source so unprocessed events and retention state
are not abandoned. Duplicate source IDs or URLs are rejected.

The Pod layout is:

```text
statistics/
  activity/activity.ttl      # Manager heartbeat branch
  events/downloads/          # authenticated append, worker read/write
  events/catalog-instances/
    test/downloads/          # one authenticated-append leaf per catalog instance
    test/survey-responses/   # anonymous per-question survey events
    dace/downloads/
    dace/survey-responses/
  snapshots/current.json     # configured admins read
  snapshots/months/*.json    # aggregate-only history, no member IDs
  state/aggregation.json     # worker only
```

Configured admins have full access only to the dedicated `activity/` branch and
read access to snapshots. The `statistics/` root itself, raw events, and
aggregation state remain accessible only to the worker. ACLs are reconciled on
every successful run, so removed admins lose their activity and snapshot
access. Raw event resources are pruned after the configured raw retention period (90 days
by default), but their URL-free event-ID tombstones remain until the matching
aggregate month leaves the aggregate retention window (24 months by default).
This keeps retained totals idempotent if an old event resource is replayed.
Cleanup runs only after state and snapshots have been committed.

Snapshot and aggregation state schema version 4 keeps the global
`downloads.total`, `downloads.byType`, `downloads.datasets`, and
`downloads.monthly` fields plus `downloads.byCatalogInstance`, an array of
`{id,label,total,byType,datasets,monthly}` entries. Event IDs are deduplicated
globally across all source containers. The aggregation state stores a SHA-256
payload fingerprint, the primary `sourceId`, and all `{sourceId,url}` locations
for every processed ID. Reusing an ID with different event payload is reported
as a partial conflict and never increments a total twice.
Only `dataset_download` and `semantic_model_download` contribute to these
counters. Retired `dataset_access` events are ignored without producing a
partial error and retained only as URL-cleanup tombstones until normal raw-event
retention removes their resources.

Version 4 adds `survey.version` and the independent
`survey.questions.system_comprehensibility` and
`survey.questions.dataset_findability` aggregates. Each question exposes
`responseCount`, `positiveCount`, `positiveRate`, the `ratings` distribution,
`monthly`, and `byCatalogInstance` (including per-instance monthly values).
Version-3 state and retained monthly snapshots migrate to empty survey
aggregates without changing existing download, activity, or catalog metrics.
Survey UUIDs are deduplicated independently from download UUIDs. Survey raw
events and malformed survey resources use the same retention and safe cleanup
rules as download events.

### One-time removal of the former `statistics-local/` container

The legacy container is deliberately never removed during normal worker startup.
After deploying this worker version, use the already configured worker OIDC
service identity to inspect the exact deletion plan first:

```bash
cd /srv/solid-data-connection-sync-worker
docker compose exec solid-data-connection-sync-worker \
  npm run statistics:cleanup-legacy
```

The command is a dry run by default. It refuses to operate unless
`STATISTICS_POD_BASE_URL` is exactly
`https://solid-community-server.tmdt.info/solidtestpod/statistics/`, recursively
validates that every listed child is a direct descendant on the same origin,
rejects redirects and never accepts a target argument. Review the complete
bottom-up plan, then execute it with the exact legacy URL as confirmation:

```bash
docker compose exec solid-data-connection-sync-worker \
  node scripts/cleanup-legacy-statistics.js \
  --execute \
  --confirm=https://solid-community-server.tmdt.info/solidtestpod/statistics-local/
```

The cleanup does not delete WebACL or ACP access-control resources directly.
They are auxiliary resources and the Solid server removes them together with
their controlled resource. An unexpected `.acl` or `.acr` entry aborts the
operation before the first deletion. If a later deletion fails, correct the
reported permission or concurrent-write problem and rerun the same command;
already missing entries are handled idempotently.

Older state is migrated while loading: historic global download buckets and
raw-event URLs are attributed to the `legacy` source, and retired access-click
counts are removed from totals at every aggregate level. Retention is
source-aware. Raw or malformed resources are removed only when that exact
source was listed successfully in the current run; an unavailable source is
left untouched and does not stop aggregation of the other instances.

Statistics service fetches accept HTTPS targets only, reject credentials,
local/internal host names, and private or reserved IP literals, and do not
follow redirects. Deployments should additionally enforce DNS resolution or an
egress allowlist to protect against DNS rebinding at the network boundary.

## Shared public-data cache

The same single worker now warms public Environmental Monitoring sources and
public catalog metadata independently of visitors. No additional worker, service
account, database migration, or volume is needed. Do not run a second worker for
each frontend. The existing shared tour aggregation and its consent checks are
separate and unchanged.

Defaults (also configurable in Compose):

| Setting | Default | Purpose |
| --- | --- | --- |
| `PUBLIC_CACHE_ENABLED` | `true` | Enable background warming |
| `PUBLIC_CACHE_MONITORING_REFRESH_SECONDS` | `3600` | Monitoring source refresh |
| `PUBLIC_CACHE_CATALOG_REFRESH_SECONDS` | `300` | Public catalog refresh |
| `PUBLIC_CACHE_REFRESH_TIMEOUT_SECONDS` | `120` | Bound a complete refresh |

Warming starts at process startup and repeats after each completed refresh;
overlapping refreshes are coalesced. Entries expire at their configured interval
and are not served indefinitely during upstream failures. This is a RAM cache:
restarting clears it and triggers a new warm-up. No data is written to Pods or
SQLite by this cache. The browser still loads on opening and once an hour while
Environmental Monitoring stays open. Type changes do not refetch sources.

Monitoring uses the 30 fixed URLs in `src/publicMonitoringSources.js`, mirrored
from the frontend's sensor, station, bicycle, and Open-Meteo configuration. Keep
these lists aligned when adding a source. Full source text/history is retained,
compressed once during warming and served with negotiated gzip. Limits are
32 MiB per monitoring document and 128 MiB uncompressed per refresh. Synthetic
weather generation remains an explicit browser action, outside this cache.

Catalog discovery uses `STATISTICS_REGISTRIES_JSON` even when statistics are
disabled. Only the registries selected by the current catalog viewer are used.
The crawl follows public registry entries, public WebIDs, catalog roots and
dataset metadata, **not** `downloadURL`/`accessURL` files or ACL resources. All
requests are anonymous: no service credentials, cookies or authorization headers.
RDF metadata about a restricted distribution may itself be public; its access
rights are preserved and the distribution is not fetched. Protected metadata
remains a direct authenticated browser read. Own metadata bypasses the cache so
edits/deletions appear immediately. Authenticated catalog roots are re-read to
include private dataset references. Incomplete registry discovery falls back to
the normal browser traversal rather than hiding members.

Catalog limits: 16 configured registries, 256 entries per registry, 2048 metadata
documents / 32 MiB per registry, 1 MiB per RDF document, and 64 MiB / 10000 reads
across a refresh. Shared references are fetched once across registries. Truncated
or unavailable parts fall back to the browser's existing access checks. Failed
rechecks evict affected public copies; newly restricted metadata can remain
visible until its bounded cache expiry. This does not cache private health data
or change the tour scheduler's shorter permission/revocation interval.

The public transport accepts HTTPS only, validates the actual DNS connection
addresses against private/reserved ranges, and refuses redirects. Client query
parameters only select **already configured, already warmed** sources; requests
cannot trigger an arbitrary URL fetch. GET routes permit configured
`WORKER_ALLOWED_ORIGINS` and exact localhost/loopback origins, without credentials.
Other worker endpoints keep their existing origin guard.

### API contract (schema version 1)

The reverse proxy strips `/sync-worker` from these paths:

| GET path | Response |
| --- | --- |
| `/public-cache/health` | Worker package version, capabilities, available/total source counts, refresh intervals |
| `/public-cache/monitoring?source=<encoded exact URL>` | Full public JSON source, `X-Cache-Updated-At`; gzip when accepted |
| `/public-cache/catalog?registry=<encoded registry URL>` | Snapshot metadata, public member/catalog mappings, first page of RDF documents |

Catalog responses contain `schemaVersion`, `registryUrl`, `revision`, `status`
(`ready`/`partial`), `discoveryComplete`, `failureCount`, `updatedAt`, `expiresAt`,
`members: [{webId,catalogUrl}]`, `documents: [{url,body,contentType}]`, and
`nextOffset`. Pages contain at most 20 documents / approximately 2 MiB of RDF;
subsequent pages omit members and require `offset` and the original `revision`.
Do not mix revisions. Relative IRIs must be resolved against each original
document URL, not the cache endpoint.

Errors use `{error: string}`: 400 malformed query, 403 disallowed origin,
404 unconfigured source/registry, 409 changed revision, 503 cold/expired cache.
Responses are `Cache-Control: no-store`; only the worker owns the bounded cache.
The frontend falls back to direct public reads when caching is unavailable.
There is deliberately **no fallback** from `/environmental/scenario/shared` to
the old dataspace-scoped endpoint, since that would expand old donation consent.

### Deployment and verification

1. Publish the changed worker, Environmental Monitoring and catalog through the
   normal versioning workflow; include reviewed new files. Wait for the relevant
   image/package actions to complete. The Dataspace Manager embed must contain
   the newly built catalog package.
2. In the central worker's existing Compose/Portainer stack, pull and recreate
   `solid-data-connection-sync-worker` using the new image. Preserve its `/data`
   volume. Keep the five registries and approved browser origins configured.
3. Update the frontend/manager images on all five instances. Each
   `/sync-worker/*` proxy must still target that same central worker. Localhost
   defaults to the test domain's proxy, not a separate local worker.
4. Run this read-only check after the first warm-up, once per frontend domain:

   ```powershell
   node .\scripts\check-public-cache.js https://solid-dataspace-test.tmdt.info
   ```

   You can also pass a complete worker base URL ending in `/sync-worker`, or run
   `npm run cache:check-deployment -- https://solid-dataspace-test.tmdt.info`.
   The check logs counts/status only, never donor identities or routes. A shared
   endpoint 404 indicates an old/wrong worker image or proxy target; clicking
   donation approval again cannot repair that. A compatible but empty shared
   feed is a different issue: check donation state and existing shared-purpose
   consent. Legacy scoped donations are not silently promoted; create a new
   request through the existing donation-reset flow if needed. Reload the open
   Monitoring view after updating/approving instead of waiting its hourly refresh.

For an independently hosted frontend without a `/sync-worker` proxy, configure
the cache base explicitly (`VITE_PUBLIC_CACHE_URL` at Monitoring build time;
`PUBLIC_CACHE_URL` in the catalog runtime environment, exposed as
`window._env_.PUBLIC_CACHE_URL`). Include that frontend origin in the worker
allowlist. Both values point to a base ending in `/sync-worker/public-cache`.

## Stored gzip monitoring sources

The fixed public allowlist includes the garden station's `.json.gz` resource as well
as its legacy JSON. The fetcher requests `application/gzip` for `.json.gz`, validates
and decompresses the complete file, then gives JSON to the existing monitoring cache.
Cache API response negotiation remains unchanged. Gzip source bodies are limited to
32 MiB in transit and 128 MiB after decompression (`maxOutputLength`); ordinary JSON
keeps its 32 MiB limit. Corrupt gzip is rejected and is not cached.

Deploy this worker and the updated Environmental Monitoring reader before Solid Sync
0.6.0. Monitoring prefers gzip and falls back to legacy JSON only while gzip returns
404. Run `node --test test/publicCache.test.js test/publicDocumentDecode.test.js`.

## REST Data Connections

Data Connection is format-independent for HTTP(S) data retrieval. GET and explicitly
confirmed read-only POST requests accept arbitrary response media types: JSON,
CSV, XML, RDF, plain text, PDF, archives, spreadsheets and unknown binary formats.
POST bodies have a configurable `requestContentType` and `requestEncoding`
(`text` for UTF-8 or `base64` for arbitrary bytes); decoded bodies are limited to
64 KiB. JSON validation applies only to a JSON request Content-Type. XML is not
parsed and external XML entities are never resolved. There is no multipart file
picker; callers may supply their own encoded request body and boundary.

Authentication supports None, Bearer, API-key headers and Basic authentication.
`connectionOptionsJson` also stores `username`, `enabled`, `readOnlyPost`,
`timeoutSeconds` (1–60), `responseMode` (`auto`, `json`, `text`, `binary`),
`storageMode` (`original` or `history`), `maxResponseMiB`, `followRedirects`,
`responsePath` (optional JSON Pointer in history mode), `pagination` (`none`,
`json`, `link`), `nextPagePath` (JSON next-page URL or null), and `maxPages` (1–20).
Missing storage settings retain the legacy JSON history; newly created Manager
connections default to original files. Charset-aware text decoding affects only
preview/history, never the saved original bytes. For incorrectly declared media
or charset, binary mode preserves the original without parsing it.

Original mode stores immutable response files alongside the JSON index. The index
records each source media type, byte count, SHA-256 and file URL. Files are stored
as octet-stream downloads to avoid Pod-side RDF transformation or active HTML;
the source media type remains in the index. Duplicate responses reuse the same
file after verifying its bytes. All pages must finish successfully before any
response is stored. If writing the index fails, already stored immutable files
are retained for recovery; existing data is never deleted. Each page remains a
separate original file. History mode retains the earlier JSON envelope and field
selection; it rejects binary payloads. Original mode permits 1–32 MiB per complete
retrieval (default 8); history permits 1–2 MiB (default 2). These limits apply to
both transferred and HTTP-decoded bytes. `Content-Encoding` is decoded by the
transport; downloadable gzip/ZIP representations themselves remain intact.

Pagination stays on the original origin and supports JSON next-page fields or
HTTP Link headers with `rel="next"`. Limits/loops fail without partial history.
Optional redirects are limited to five hops, validate each destination, forbid
HTTPS downgrades and never forward credentials/custom headers or POST bodies to
another origin (303 may switch to GET). Private networks remain blocked unless
an internal origin is explicitly allowed by the operator. Redirects default off
for old connections and on for newly created Manager connections.

POST collection must not change source data. OAuth authorization-code/refresh
flows, provider-specific signatures, bidirectional protocols and automatic
semantic transformations require additional adapters. This connector does not
claim to support every authentication protocol or every service's pagination.

Authenticated `/participants/preview` tests a request without writing Pod data.
`/participants/seal` seals credentials with AES-256-GCM and binds them to the
verified WebID and connection identifier. A stable `WORKER_DB_SECRET` of at least
32 characters is required. Back up that key with the deployment secrets; losing
it requires re-entering credentials. The browser cannot decrypt sealed credentials.
Legacy demo-XOR values (with and without prefix) remain readable and are upgraded
when the connection is saved. No new personal Solid account credential is needed:
new connection setup delegates folder access to the worker service WebID.

Current JSON histories contain at most 500 entries and approximately 2 MiB.
Older entries are preserved in immutable archive files; there is no automatic
history deletion. Every update uses the Pod resource ETag. A truncated history of
the known format is backed up byte-for-byte before complete entries are recovered.
Ambiguous corruption, unavailable backups or concurrent modifications prevent an
update. Removing a connection in the Manager removes only its configuration.

The Test deployment sets `WORKER_CONNECTION_NAMESPACE=test`, uses its own database
and encryption key, and reads/writes only `connections/test/` in each participant
Pod. Its statistics and activity-donation schedulers stay disabled. Production
leaves the namespace empty for backward compatibility with `connections/`.
The Manager's `test` profile must enable `public.syncWorker.enabled`. Restart the
Test access gateway after deploying its new authenticated preview/seal routes.
No catalog dataset is published automatically; use the catalog's validated
publication flow to register a collected file and its representation description.


## Continuous HTTP streams

Only connections explicitly configured with `options.mode: "stream"` use this
collector. Missing/`periodic` mode retains the existing polling behavior. Choose
`streamFormat`: `sse`, `ndjson`, `json-seq` (RFC 7464), or `raw`. SSE uses GET and
requires `text/event-stream`; the other formats also support confirmed read-only
POST, including the existing authentication, request body and redirect options.
This is HTTP response streaming, not WebSocket, MQTT or a video player.

`streamIntervalSeconds: 0` (default) inherits `WORKER_SYNC_TICK_SECONDS`, the actual
worker interval configured in the Admin Area. An explicit value from 10 to 86400
seconds overrides it. The interval closes storage sections while keeping the HTTP
connection open. `streamSegmentMiB` (1–8, default 1) also closes a section when full;
structured records remain whole (maximum 1 MiB per record). Empty intervals create
no files. A transport read is never treated as an SSE/NDJSON/JSON-sequence record.
Raw streams preserve arbitrary bytes without assuming record boundaries.

Sections are immutable original files; their MIME type, bytes, event count and
capture times are recorded in `<storageDocumentUrl>.stream.json`. This separate
index protects previous polling histories, including when a connection is
explicitly switched to streaming. Existing files are never removed when pausing
or deleting a connection. Only an enabled connection is collected. Settings are
reconciled every 30 seconds and immediately after a Manager save/delete request.

Complete received frames enter an encrypted, durable SQLite outbox
`connection-streams.sqlite` alongside the worker database. Back up that file and
its WAL consistently with `WORKER_DB_SECRET`; the key must be at least 32 characters.
A pending section is retried before reception resumes; its SSE cursor advances
only after the Pod index is written. Retrying the same section is idempotent.
SSE reconnect uses `Last-Event-ID` when supplied by the source. Replay and duplicate
handling ultimately depend on the source; this is not an exactly-once guarantee.
NDJSON, JSON-sequences and raw streams have no generic replay cursor. Interruptions
or discarded incomplete records set a visible possible-gap indication.

Limits: 4 concurrent streams per WebID, 16 per worker, 32 MiB decoded data/minute
per stream, 64 MiB pending payload across the worker. These bounds protect the
shared server; reaching them interrupts/suspends reception and can cause a source
gap. `streamIdleSeconds` is 15–3600 (default 300); `timeoutSeconds` bounds connection
setup only. Reconnection backs off to 60 seconds. SSE HTTP 204 ends the subscription
until configuration changes. Stream preview is limited to 5 seconds, 64 KiB or
five complete events and never writes Pod data. Binary preview is hexadecimal.

Test namespace isolation, verified Solid login, Pod URL confinement, SSRF/DNS
checks and credential sealing also apply to streams. No existing connection or
catalog entry is migrated when deploying this feature.

## Tests

`npm test` runs both the JavaScript suites and the Python provider tests. Python 3
and timezone data are required, as in the worker image. To run one part, use
`npm run test:js` or `npm run test:python`. `npm run check` checks every JavaScript
source, maintenance script and test without executing imports or starting jobs.

### Folder relocation coordination

Authenticated `/participants/relocations` calls coordinate Data Manager folder renames. A durable row in `managed-imports.sqlite.resource_moves` gates all writes for the authenticated owner while the browser copies and verifies resources. `begin` rejects active periodic/managed jobs and drains streams; unflushed frames/outbox entries prevent the move. `commit` conditionally changes only import URL settings, preserving credentials, schedules, enabled flags and historical run records. `finish` releases the gate after source cleanup. Interrupted transactions stay gated across restarts, to be resumed with the browser recovery journal. Do not delete or expire active rows to clear an error without checking the Pod and restoring/completing the recorded operation. Test relocation is restricted to the Test connection namespace.
