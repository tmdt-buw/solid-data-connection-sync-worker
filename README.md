# Solid Data Connection Sync Worker

Background service for Solid Dataspace connections and managed imports. It runs independently of the browser, reads authorized connection definitions, retrieves source data and writes the configured Pod representations. It also maintains public catalog/source caches, exposes a public Pod-data query API and optionally processes statistics and City Tours donations.

## Run with Solid Dataspace

Use the [central local setup](https://github.com/hoelk-f/solid-dataspace/blob/main/LOCAL_DEVELOPMENT.md) for a complete working environment. It provides the gateway, request-signing key, encrypted state, namespace and frontend routes. Published images and source development are both supported. The local worker is separate from the server workers.

The managed deployment has one worker/state set in production and another in live Test. Production profiles share their environment's services; there is no requirement to run five old stacks or a separate Portainer worker. Shared Test managed imports remain paused until explicitly activated for a controlled test. Namespace isolation alone does not isolate two developers using the same Pod and target.

## Runtime and credentials

Use Node 22 or 24; Python 3 and timezone data are also required for the provider implementations/tests. Configure the same Solid service identity in the host and worker:

- `WORKER_WEBID`, `WORKER_OIDC_ISSUER`, `WORKER_CLIENT_ID`, `WORKER_CLIENT_SECRET` (the corresponding `SOLID_SYNC_WORKER_*` aliases are supported).
- `WORKER_DB_PATH`: persistent SQLite location; the database directory also holds managed-import state.
- `WORKER_DB_SECRET`: stable encryption key for stored credentials. Retain it with database backups.
- `WORKER_ACCESS_KEY_FILE`: gateway assertion key file for protected participant/connection routes. It is not the Solid client secret.
- `WORKER_ALLOWED_ORIGINS`: exact supported browser origins, including local ports where appropriate.
- `WORKER_CONNECTION_NAMESPACE`: use `test` for isolated test connection configuration.
- `WORKER_SYNC_TICK_SECONDS`: periodic connection scheduler interval. Managed imports have their own schedules and streams have their own section intervals.

In Data Connection the owner explicitly authorizes access to the intended connection/data resources. A worker WebID or configured client secret alone does not bypass Pod ACLs. Browser login and service client credentials are different. No Google OAuth client or Google Fit job is automatically created by starting this worker.

For isolated source development, configure a private `.env` using [.env.example](.env.example) as a variable reference, replacing placeholder credentials and keys and choosing a writable local database directory. Node does not load `.env` through `npm start` automatically:

```sh
npm ci
node --env-file=.env src/index.js
```

Public health endpoints can be checked without participant authorization. Protected integration routes need the corresponding gateway/signature setup; the central local mode configures this automatically. The worker's own `docker-compose.yml` is an integration file: it references the sibling orchestration `.env` and an existing Docker network. It is not a fresh-machine quickstart.

On a Dataspace host, `/sync-worker/` proxies the worker. Useful read-only checks are `/health`, `/statistics/health` and `/public-cache/health`. Protected operations such as participant registration are authenticated through the gateway, not by trusting a WebID in the request body.

## Connection types, managed imports and public queries

- Personal HTTP/REST and Home Assistant connections support scheduled reads. REST representations can be JSON, text or binary; storage modes are described below.
- Continuous SSE, NDJSON/JSON-sequence and raw streams close storage sections at configured intervals without reopening the stream for every section.
- [Managed imports](IMPORTS.md) cover supported public-provider recipes, previews, credentials, scheduling, gzip histories, verification, backups and Cron takeover. They are created/edited in Data Connection alongside other connection types. Provider-specific transformations are maintained code, not arbitrary uploaded scripts.
- [Public Pod query API](PUBLIC_DATA_API.md) serves GET-only catalog-discovered public data under `/public-data/v1`. It supports bounded filtering, latest observations and JSON/CSV/NDJSON output. Restricted sources are not exposed through service credentials. An API description in the catalog does not cause the worker to call an external API.

Measurements remain in Pods. SQLite stores operational state, not the authoritative DCAT catalog. Back up operational databases, encryption/request keys and any stream outbox before moving/replacing a worker. Preserve Pod files and their access rules independently.

## Optional City Tours donation scenario

This scheduler supports the existing City Tours donation contract. It is separate from the current Explorer's curated catalog-layer API and is not automatically enabled by opening the map.

The optional Urban Data Explorer scheduler reuses the worker service WebID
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
discovery limits apply only to the Urban Data Explorer path and do not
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
approve its new Urban Data Explorer request. No existing Pod data or ACL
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

## Registry-scoped public cache

The environment's worker warms public catalog metadata and catalog-linked environmental files independently of visitors. Configure `PUBLIC_CACHE_REGISTRIES_JSON` with the supported registry IDs/URLs. If it is absent, the worker falls back to `STATISTICS_REGISTRIES_JSON`; statistics collection need not be enabled. Frontends select their configured profile's registry, not an arbitrary cross-profile union.

| Setting | Default | Purpose |
| --- | --- | --- |
| `PUBLIC_CACHE_ENABLED` | `true` | Enable warming |
| `PUBLIC_CACHE_MONITORING_REFRESH_SECONDS` | `3600` | Source refresh interval |
| `PUBLIC_CACHE_CATALOG_REFRESH_SECONDS` | `300` | Metadata refresh interval |
| `PUBLIC_CACHE_REFRESH_TIMEOUT_SECONDS` | `120` | Refresh deadline |

The cache is bounded, derived in-memory state. Restarting clears it and starts a new warm-up; it does not replace Pod storage. Requests are anonymous, restricted metadata/files are not fetched with worker credentials, and failed/expired entries are not served indefinitely. The cache never grants access or changes ACLs. Public metadata can describe a restricted distribution without making that file readable.

Catalog discovery follows registry members, profiles, catalog roots and records. The environmental source resolver additionally follows supported, catalog-declared public distributions and history containers. New map integration should use this registry/catalog path. `src/publicMonitoringSources.js` and the older monitoring endpoint remain compatibility support, not the source list for the curated Explorer. Neither this cache nor the Explorer generates synthetic weather or enables imports.

Catalog pages contain bounded RDF documents and a revision. Clients must keep that revision across subsequent pages and restart pagination on 409, rather than combine snapshots from two refreshes. Original document URLs remain the base for relative RDF IRIs. Authenticated private reads remain outside the anonymous cache. Cache freshness is not proof that a source sensor is measuring now.

### Public endpoints

The reverse proxy strips `/sync-worker`:

| GET path | Purpose |
| --- | --- |
| `/public-cache/health` | Capabilities, refresh status and counts |
| `/public-cache/catalog?registry=<URL>` | Public member/catalog mapping and paged RDF metadata |
| `/public-cache/environmental-sources?registry=<URL>` | Catalog-derived source inventory (schema version 2) |
| `/public-cache/environmental-sources?registry=<URL>&source=<URL>` | An eligible public file declared by that registry's catalog |
| `/public-cache/environmental?registry=<URL>` | Compatibility environmental source inventory |
| `/public-cache/monitoring?source=<URL>` | Compatibility configured monitoring cache |

URL-encode parameter values. Source URLs are checked against the configured registry/catalog sources; these routes are not arbitrary-URL proxies. Catalog responses include `revision`, `members`, `documents`, `nextOffset`, refresh/expiry and discovery completeness. Later pages require `offset` and the same `revision`. Errors distinguish invalid queries, unknown sources, changed revisions and temporarily unavailable cache data. Gzip transport is negotiated separately from stored `.json.gz` resources.

### Deployment and verification

Publish matching worker/client versions and wait for their image/package workflows. Update the worker within the intended environment, retaining its data volume, secrets and import enabled/paused flags. Do not start a duplicate worker against the same source/target/state. Profile domains must route to their environment's worker. The current central laptop setup starts its own local worker; it does not register personal connections in the shared server worker.

Check `/sync-worker/public-cache/health` and the configured registry's catalog/source endpoints after warm-up. The existing `scripts/check-public-cache.js` is a legacy combined cache/donation check: donation-feed expectations are relevant only if that optional feature is configured. A missing optional donation feed is not evidence that the current catalog-driven map is broken.

The catalog accepts `PUBLIC_CACHE_URL` for its public cache base. The current Python Explorer service uses `CATALOG_CACHE_BASE`; see its README. Legacy clients may use `VITE_PUBLIC_CACHE_URL`. Allow the actual frontend origins when they do not use a same-origin proxy. Never use a public cache to forward a protected Solid session.

## Stored gzip monitoring sources

The fixed public allowlist includes the garden station's `.json.gz` resource as well
as its legacy JSON. The fetcher requests `application/gzip` for `.json.gz`, validates
and decompresses the complete file, then gives JSON to the existing monitoring cache.
Cache API response negotiation remains unchanged. Gzip source bodies are limited to
32 MiB in transit and 128 MiB after decompression (`maxOutputLength`); ordinary JSON
keeps its 32 MiB limit. Corrupt gzip is rejected and is not cached.

Deploy this worker and the updated Urban Data Explorer reader before Solid Sync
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
